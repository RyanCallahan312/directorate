import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { Location } from "@opencode/schema/location";
import { Money } from "@opencode/schema/money";
import { Session } from "@opencode/schema/session";
import { SessionInbox } from "@opencode/schema/session-inbox";
import { WorkspaceID } from "@opencode/schema/workspace-id";
import {
  createEffectActor,
  createEffectLogic,
  join,
  sendAndAwait,
} from "@xstate/effect";
import {
  DateTime,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Schema,
} from "effect";
import { badArgument } from "effect/PlatformError";
import { TestClock } from "effect/testing";
import { types } from "xstate";
import type { AnyActorLogic, InputFrom, OutputFrom } from "xstate";

import { SettingsStore } from "../../src/feature/settings/settings.ts";
import { settingsUnavailable } from "../../src/feature/settings/store.ts";
import {
  MessageIdSchema,
  SessionIdSchema,
} from "../../src/platform/host-id.ts";
import { Host, RequestIdSchema } from "../../src/platform/platform.ts";
import { channelOf } from "../../src/platform/reply-channel.ts";
import { EpochMillis } from "../../src/platform/stored.ts";
import { SealNotFound } from "../../src/records/record-errors.ts";
import {
  Records,
  ReportPublication,
  StoreVersion,
} from "../../src/records/records.ts";
import { SessionMarkers, SessionRouting } from "../../src/seal/seal.ts";
import { reviewCancellation } from "../../src/workflow/review/cancellation-latches.ts";
import { Recovery } from "../../src/workflow/review/custody.ts";
import { ReviewDesk } from "../../src/workflow/review/desk.ts";
import { ReviewJobs, reviewJobs } from "../../src/workflow/review/door-jobs.ts";
import {
  finished,
  reviewJob,
  submitReviewCommand,
} from "../../src/workflow/review/door.ts";
import { captureLogic } from "../../src/workflow/review/effect/capture.ts";
import { epilogueLogic } from "../../src/workflow/review/effect/epilogue.ts";
import { fileLogic } from "../../src/workflow/review/effect/file.ts";
import { freshLogic } from "../../src/workflow/review/effect/fresh.ts";
import { probeLogic } from "../../src/workflow/review/effect/probe.ts";
import { refreshLogic } from "../../src/workflow/review/effect/refresh.ts";
import { restoreLogic } from "../../src/workflow/review/effect/restore.ts";
import { settingsLogic } from "../../src/workflow/review/effect/settings.ts";
import { transactLogic } from "../../src/workflow/review/effect/transact.ts";
import { wakeLogic } from "../../src/workflow/review/effect/wake.ts";
import { RecoveryProducer } from "../../src/workflow/review/foreign-recovery.ts";
import { reconcileLogic } from "../../src/workflow/review/logic.ts";
import { reviewMachine } from "../../src/workflow/review/machine/machine.ts";
import { TransactedSchema } from "../../src/workflow/review/protocol.ts";
import type { LineAnswerSchema } from "../../src/workflow/review/protocol.ts";
import { makeHost } from "../dispatch-property-support.ts";
import { bareSeal } from "../fixtures.ts";
import { expectWarnings, runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

const at = EpochMillis.make(1_767_225_600_000.25);
const seal = bareSeal({ repo: "/settings-repo" });
const { id } = seal;

const absent = () =>
  StoreVersion.make({ commit: null, ledger: null, seal: null });

const stamped = () =>
  Schema.decodeSync(StoreVersion)({
    commit: null,
    ledger: null,
    seal: { ino: "10", mtime: at, size: 34 },
  });

const ioFailure = badArgument({
  description: "injected disk failure",
  method: "stat",
  module: "FileSystem",
});

const inactive = <L extends AnyActorLogic>(_logic: L) =>
  createEffectLogic({
    effect: (): Effect.Effect<OutputFrom<L>> => Effect.never,
    schemas: { input: types<InputFrom<L>>() },
  });

for (const taken of [false, true]) {
  test(`an interrupted Review ask ${taken ? "keeps its taken job latch until settlement" : "drops its still-queued body and latch"}`, () =>
    runPromise(
      Effect.gen(function* latchCustody() {
        const requestId = RequestIdSchema.make("ask-latch-custody");
        const submitted = yield* Deferred.make<true>();
        const jobs = reviewJobs();
        const cancels = reviewCancellation();
        const store = yield* Records;

        const submit = submitReviewCommand(
          {
            ask: (_, _key, event) =>
              Effect.sync(() => event(requestId)).pipe(
                Effect.andThen(Deferred.succeed(submitted, true)),
                Effect.andThen(Effect.never)
              ),
            post: () => Effect.die("not a post"),
          },
          channelOf<true, never>("1 minute"),
          jobs,
          cancels,
          reviewJob(store)
        );

        const waiter = yield* submit(id, false, () =>
          Effect.succeed(finished(undefined, "cancelled"))
        ).pipe(Effect.forkChild);

        yield* Deferred.await(submitted);
        const latch = Option.getOrThrow(cancels.latchOf(requestId));
        const job = taken ? yield* jobs.take(requestId) : Option.none();

        yield* Fiber.interrupt(waiter);

        if (!taken) {
          assert.ok(
            Option.isNone(yield* jobs.take(requestId)),
            "untaken body is discarded"
          );
          assert.ok(
            Option.isNone(cancels.latchOf(requestId)),
            "untaken latch is discarded with its body"
          );

          return;
        }

        assert.equal(
          Option.getOrUndefined(cancels.latchOf(requestId)),
          latch,
          "taken job retains its original latch"
        );
        assert.equal(
          yield* Deferred.isDone(latch),
          true,
          "cancellation trips the retained latch"
        );
        yield* Option.getOrThrow(job);
        assert.ok(
          Option.isNone(cancels.latchOf(requestId)),
          "taken job releases its latch on settlement"
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mock(Records, {
            root: seal.repo,
            version: () => Effect.succeed(absent()),
          })
        )
      )
    ));
}

test("empty capture and empty transaction have different store dependencies", () => {
  const events: string[] = [];
  const requestId = RequestIdSchema.make("invoke-request");
  const version = stamped();

  const result = TransactedSchema.make({
    at,
    outcome: "revised",
    seal,
    version,
  });

  const jobs = (found: boolean) =>
    Layer.mock(ReviewJobs, {
      discardQueued: () => assert.fail("the invoke only takes jobs"),
      queue: () => assert.fail("the invoke only takes jobs"),
      take: (key) =>
        Effect.sync(() => {
          events.push(`take:${key}`);

          return found
            ? Option.some(
                Effect.sync(() => {
                  events.push("run");

                  return result;
                })
              )
            : Option.none();
        }),
    });

  return runPromise(
    Effect.gen(function* jobsById() {
      yield* TestClock.setTime(at);
      const input = { id, requestId };

      for (const logic of [captureLogic, transactLogic]) {
        const present = yield* createEffectActor(logic, { input }).pipe(
          Effect.flatMap(join),
          Effect.provide(jobs(true))
        );

        assert.deepEqual(present, result);
      }

      const capture = yield* createEffectActor(captureLogic, { input }).pipe(
        Effect.flatMap(join),
        Effect.provide(jobs(false))
      );

      assert.deepEqual(capture, {
        at,
        outcome: "cancelled",
        seal: undefined,
        version: undefined,
      });

      const transaction = yield* createEffectActor(transactLogic, {
        input,
      }).pipe(Effect.flatMap(join), Effect.provide(jobs(false)));

      assert.deepEqual(transaction, { ...capture, version });
      assert.deepEqual(events, [
        `take:${requestId}`,
        "run",
        `take:${requestId}`,
        "run",
        `take:${requestId}`,
        `take:${requestId}`,
        `version:${id}`,
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide([
        TestClock.layer(),
        Layer.mock(Records, {
          root: "/unused-store",
          version: (key) =>
            Effect.sync(() => {
              events.push(`version:${key}`);

              return version;
            }),
        }),
      ])
    )
  );
});

test("freshness distinguishes a known absent store version from a failed read and preserves fractional time", () =>
  runPromise(
    Effect.gen(function* freshness() {
      yield* TestClock.setTime(at);
      const held = stamped();

      const cases = [
        {
          changed: false,
          read: Effect.succeed(held),
          reads: 0,
          version: undefined,
        },
        {
          changed: false,
          read: Effect.succeed(stamped()),
          reads: 1,
          version: held,
        },
        {
          changed: true,
          read: Effect.succeed(absent()),
          reads: 1,
          version: held,
        },
        {
          changed: false,
          read: Effect.fail(ioFailure),
          reads: 1,
          version: held,
        },
      ];

      for (const { read, version, changed, reads } of cases) {
        let calls = 0;

        const actual = yield* createEffectActor(freshLogic, {
          input: { id, version },
        }).pipe(
          Effect.flatMap(join),
          Effect.provide(
            Layer.mock(Records, {
              root: "/unused-store",
              version: (key) =>
                Effect.suspend(() => {
                  assert.equal(key, id);
                  calls += 1;

                  return read;
                }),
            })
          )
        );

        assert.deepEqual(actual, { at, changed });
        assert.equal(calls, reads);
      }
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  ));

test("restore reads the replacement seal first and samples its version after the read", () =>
  runPromise(
    Effect.gen(function* restoring() {
      yield* TestClock.setTime(at);
      const events: string[] = [];
      const version = stamped();
      const missing = new SealNotFound({ id });
      let load: Effect.Effect<typeof seal, SealNotFound> = Effect.succeed(seal);

      let readVersion: Effect.Effect<StoreVersion, typeof ioFailure> =
        Effect.succeed(version);

      const run = createEffectActor(restoreLogic, { input: { id } }).pipe(
        Effect.flatMap(join),
        Effect.scoped,
        Effect.provide(
          Layer.mock(Records, {
            load: (key) =>
              Effect.suspend(() => {
                events.push(`load:${key}`);

                return load;
              }),
            root: "/unused-store",
            version: (key) =>
              Effect.suspend(() => {
                events.push(`version:${key}`);

                return readVersion;
              }),
          })
        )
      );

      assert.deepEqual(yield* run, { at, outcome: "unchanged", seal, version });
      assert.deepEqual(events.splice(0), [`load:${id}`, `version:${id}`]);

      readVersion = Effect.fail(ioFailure);
      assert.deepEqual(yield* run, {
        at,
        outcome: "unchanged",
        seal,
        version: undefined,
      });
      assert.deepEqual(events.splice(0), [`load:${id}`, `version:${id}`]);

      load = Effect.fail(missing);
      const outcome = yield* Effect.flip(run);
      assert.equal(outcome, missing);
      assert.deepEqual(events, [`load:${id}`]);
    }).pipe(Effect.provide(TestClock.layer()))
  ));

test("the invoked epilogue closes before notice, reuses the raw recovered ID, and only then clears its debt", () =>
  runPromise(
    Effect.gen(function* closing() {
      const owner = SessionIdSchema.make("ses_epilogue_owner");
      const parent = SessionIdSchema.make("ses_epilogue_parent");

      const recovered = bareSeal({
        ownerSession: owner,
        recovery: Recovery.make({
          id: MessageIdSchema.make("msg_recovery"),
          ownerSession: owner,
        }),
        reportedAt: DateTime.makeUnsafe(Math.trunc(at)),
      });

      const { host: fixture } = yield* makeHost;
      const { directory } = fixture.location;
      const home = WorkspaceID.make("wrk_local");
      const away = WorkspaceID.make("wrk_elsewhere");

      const location = Location.Info.make({
        ...fixture.location,
        workspaceID: home,
      });

      const events: string[] = [];

      const attempts: Parameters<Host["Service"]["session"]["synthetic"]>[0][] =
        [];

      const admitted = new Set<string>();
      let close = Effect.void;
      let acknowledge: Effect.Effect<void, typeof ioFailure> = Effect.void;
      let parentWorkspace = home;

      const host = Host.of({
        ...fixture,
        location,
        session: {
          ...fixture.session,
          get: ({ sessionID }) =>
            Effect.sync(() => {
              events.push(`get:${sessionID}`);

              const timestamp = DateTime.makeUnsafe(at);

              return Session.Info.make({
                cost: Money.USD.zero,
                id: sessionID,
                location: {
                  directory,
                  workspaceID: sessionID === owner ? home : parentWorkspace,
                },
                parentID: sessionID === owner ? parent : undefined,
                projectID: location.project.id,
                time: { created: timestamp, updated: timestamp },
                tokens: {
                  cache: { read: 0, write: 0 },
                  input: 0,
                  output: 0,
                  reasoning: 0,
                },
              });
            }),
          synthetic: (input) =>
            Effect.sync(() => {
              events.push("send");
              attempts.push(input);
              assert.ok(input.id, "the recovered notice sends an explicit ID");
              admitted.add(input.id);

              return SessionInbox.Synthetic.make({
                delivery: "queue",
                id: input.id,
                payload: { text: input.text },
                sessionID: input.sessionID,
                time: { created: DateTime.makeUnsafe(at) },
              });
            }),
        },
      });

      const run = createEffectActor(epilogueLogic, {
        input: { id, seal: recovered },
      }).pipe(
        Effect.flatMap(join),
        Effect.provide([
          Layer.mock(ReportPublication, {
            epilogueDone: (key) =>
              Effect.suspend(() => {
                events.push(`done:${key}`);

                return acknowledge;
              }),
            readReport: (key) =>
              Effect.sync(() => {
                events.push(`read:${key}`);

                return "# Directive";
              }),
          }),
          Layer.mock(SessionMarkers, {
            close: (record) =>
              Effect.suspend(() => {
                events.push(`close:${record.id}`);

                return close;
              }),
          }),
          Layer.mock(SessionRouting, {}),
          Layer.succeed(Host, host),
          NodeCrypto.layer,
        ]),
        Effect.scoped
      );

      const ordered = [
        `read:${id}`,
        `close:${id}`,
        `get:${owner}`,
        `get:${parent}`,
        "send",
        `done:${id}`,
      ];

      yield* run;
      assert.deepEqual(events.splice(0), ordered);

      expectWarnings(
        /closing the sessions of the filed/u,
        /could not finish the filing/u
      );
      close = Effect.die("host unavailable");
      acknowledge = Effect.fail(ioFailure);
      yield* run;
      assert.deepEqual(
        events.splice(0),
        ordered,
        "handled close failure does not skip notice or acknowledgement"
      );
      assert.equal(attempts.length, 2, "the invoke does send on replay");
      assert.deepEqual(
        attempts[1],
        attempts[0],
        "the exact raw notice is replayed"
      );
      assert.deepEqual(attempts[0], {
        id: [...admitted][0],
        resume: false,
        sessionID: parent,
        text: `The Directorate finished the recovered review ${id}:\n\n# Directive`,
      });
      assert.equal(admitted.size, 1, "the host can dedupe by raw ID");

      close = Effect.void;
      acknowledge = Effect.void;
      parentWorkspace = away;
      yield* run;
      assert.deepEqual(
        events,
        ordered.filter((event) => event !== "send")
      );
      assert.equal(attempts.length, 2);
    })
  ));

test("the final waiter shares the actual settings load result, including known absence and retry after failure", () =>
  runPromise(
    Effect.gen(function* settingsReplies() {
      const loadedAt = EpochMillis.make(Math.trunc(at));
      yield* TestClock.setTime(loadedAt);

      const open = bareSeal({
        createdAt: DateTime.makeUnsafe(loadedAt),
        deadline: DateTime.makeUnsafe(loadedAt + 60_000),
        repo: seal.repo,
      });

      const started = yield* Deferred.make<true>();
      const release = yield* Deferred.make<true>();
      const failed = yield* Deferred.make<typeof LineAnswerSchema.Type>();
      const served = yield* Deferred.make<typeof LineAnswerSchema.Type>();
      let reads = 0;

      const realSettings = Layer.mock(SettingsStore, {
        load: (repo) =>
          Effect.suspend(() => {
            assert.equal(repo, open.repo);
            reads += 1;

            return reads === 1
              ? Deferred.succeed(started, true).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.andThen(
                    Effect.fail(
                      settingsUnavailable("Cannot read", new Error("busy disk"))
                    )
                  )
                )
              : Effect.succeed({
                  effective: {},
                  files: {},
                  global: {},
                  project: {},
                });
          }),
      });

      const noSeal = yield* createEffectActor(settingsLogic, {
        input: { id, seal: undefined },
      }).pipe(Effect.flatMap(join), Effect.provide(realSettings));

      assert.deepEqual(noSeal, { frozen: false, line: undefined });
      assert.equal(reads, 0);

      const machine = reviewMachine.provide({
        actors: {
          capture: inactive(captureLogic),
          epilogue: inactive(epilogueLogic),
          file: inactive(fileLogic),
          fresh: inactive(freshLogic),
          probe: inactive(probeLogic),
          reconcile: inactive(reconcileLogic),
          refresh: inactive(refreshLogic),
          restore: inactive(restoreLogic),
          transact: inactive(transactLogic),
          wake: inactive(wakeLogic),
        },
      });

      const actor = yield* createEffectActor(machine, {
        input: {
          at: loadedAt,
          capture: undefined,
          holder: RequestIdSchema.make("settings-invoke:recovery-holder:1"),
          id: open.id,
          loadedAt,
          owed: false,
          quiet: true,
          seal: open,
          version: absent(),
        },
      }).pipe(
        Effect.provide([
          realSettings,
          Layer.succeed(RecoveryProducer, {
            own: () => Effect.die("the fixture did not enter foreign recovery"),
            start: () =>
              Effect.die("the fixture did not offer a foreign recovery"),
          }),
          Layer.mock(ReviewDesk, {
            line: ({ line, requestIds, served: wasServed }) =>
              Deferred.succeed(line === undefined ? served : failed, {
                line,
                requestIds,
                served: wasServed,
              }).pipe(Effect.asVoid),
            loadedAt: () => loadedAt,
          }),
        ])
      );

      const first = RequestIdSchema.make("settings-first");
      const last = RequestIdSchema.make("settings-last");
      const retry = RequestIdSchema.make("settings-retry");

      const request = (requestId: typeof first) =>
        sendAndAwait(actor, { requestId, type: "GET_SETTINGS_LINE" });

      yield* request(first);
      yield* Deferred.await(started);
      yield* request(last);
      yield* Deferred.succeed(release, true);
      assert.deepEqual(yield* Deferred.await(failed), {
        line: "unreadable: Cannot read: busy disk",
        requestIds: [first, last],
        served: true,
      });

      yield* request(retry);
      assert.deepEqual(yield* Deferred.await(served), {
        line: undefined,
        requestIds: [retry],
        served: true,
      });
      assert.ok(actor.getSnapshot().matches("open.settings.frozen"));
      assert.equal(reads, 2);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  ));
