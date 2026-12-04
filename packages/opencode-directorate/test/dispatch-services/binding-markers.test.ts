import { afterAll, afterEach, onTestFinished, spyOn, test } from "bun:test";
// A session's `directorate-seal` marker has one writer in the process, the session's Binding: an old review's epilogue
// in one activation cannot erase the newer review's marker another activation wrote, and a clear the Binding is asked
// for while it is changing the session's review waits until the change is done. A bureau built without Bindings
// compares and removes the marker itself.
import assert from "node:assert/strict";
import {
  existsSync,
  readFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import type { Plugin } from "@opencode/plugin/effect";
import { Location } from "@opencode/schema/location";
import { ProjectID } from "@opencode/schema/project-id";
import { createEffectActor, join } from "@xstate/effect";
import {
  ConfigProvider,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";

import { platformLayer } from "../../src/composition.ts";
import { Actor } from "../../src/feature/agents/agent.ts";
import { SessionIdSchema } from "../../src/platform/host-id.ts";
import type { SessionId } from "../../src/platform/host-id.ts";
import {
  bindingClaim,
  Host,
  hostLocationKey,
  RequestIdSchema,
  SessionHints,
  WriterClaims,
} from "../../src/platform/platform.ts";
import { Records } from "../../src/records/records.ts";
import { Seal } from "../../src/seal/record.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import type { SealId } from "../../src/seal/seal-id.ts";
import { SessionMarkers, SessionRouting } from "../../src/seal/seal.ts";
import {
  bindings,
  SealInputSchema,
} from "../../src/workflow/review/binding.ts";
import {
  activationLatches,
  BindingCancellationLatches,
} from "../../src/workflow/review/binding/cancellation-latches.ts";
import { recoverLogic } from "../../src/workflow/review/binding/effect/recover.ts";
import { validateLogic } from "../../src/workflow/review/binding/effect/validate.ts";
import { BindingIntent } from "../../src/workflow/review/binding/intent.ts";
import { BindingReplies } from "../../src/workflow/review/binding/ports.ts";
import { reviewLayer } from "../../src/workflow/review/bureau.ts";
import { ReviewConflict } from "../../src/workflow/review/lifecycle.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
import { runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

const stateDir = mkdtempSync(path.join(tmpdir(), "directorate-markers-"));

afterAll(() => rmSync(stateDir, { force: true, recursive: true }));

const T0 = DateTime.makeUnsafe("2026-07-07T09:00:00.000Z");
const SEAL_ENTRY = "directorate-seal";

let unique = 0;

const freshId = () =>
  SealIdSchema.make(
    `directorate-20260707090000-${(unique += 1).toString(16).padStart(6, "0")}`
  );

/**
 * The host every activation in a test shares: session records, and each session's instruction entries. `holdList`
 * holds the next read of a session's entries after it has read them, until `release` completes.
 */
const sharedHost = () => {
  const entries = new Map<string, Map<string, string>>();

  let hold:
    | { entered: Deferred.Deferred<true>; release: Deferred.Deferred<true> }
    | undefined;

  // SAFETY: the bureau and the Binding touch only the session domain below in these tests.
  const host = Object.assign(Object.create(null) as Plugin.Context, {
    location: { directory: stateDir },
    session: {
      get: ({ sessionID }: { sessionID: string }) =>
        Effect.succeed({
          agent: "directorate_liaison",
          id: sessionID,
          location: { directory: stateDir },
          time: {},
        }),
      instructions: {
        entry: {
          list: ({ sessionID }: { sessionID: string }) =>
            Effect.gen(function* list() {
              const read = [...(entries.get(sessionID) ?? [])].map(
                ([key, value]) => ({ key, value })
              );

              const held = hold;

              hold = undefined;

              if (held) {
                yield* Deferred.succeed(held.entered, true);
                yield* Deferred.await(held.release);
              }

              return read;
            }),
          put: (e: { key: string; sessionID: string; value: string }) =>
            Effect.sync(() => {
              const map = entries.get(e.sessionID) ?? new Map<string, string>();
              entries.set(e.sessionID, map.set(e.key, e.value));
            }),
          remove: (e: { key: string; sessionID: string }) =>
            Effect.sync(() => {
              entries.get(e.sessionID)?.delete(e.key);
            }),
        },
      },
      interrupt: () => Effect.void,
      synthetic: () => Effect.void,
    },
  });

  return {
    holdList: (
      entered: Deferred.Deferred<true>,
      release: Deferred.Deferred<true>
    ) => {
      hold = { entered, release };
    },
    host,
    /** The seal id a session's marker names, if any. */
    marker: (session: SessionId) => entries.get(session)?.get(SEAL_ENTRY),
    /** Puts a marker on a session as an earlier review's Binding would have. */
    plant: (session: SessionId, seal: SealId) => {
      const map = entries.get(session) ?? new Map<string, string>();
      entries.set(
        session,
        map.set(SEAL_ENTRY, `Active Directorate containment seal ${seal}`)
      );
    },
  };
};

const bureauServices = (host: Plugin.Context) =>
  Layer.build(
    reviewLayer.pipe(
      Layer.provideMerge(Layer.succeed(Host, host)),
      Layer.provideMerge(platformLayer),
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnvRecord({ DIRECTORATE_STATE_DIR: stateDir })
        )
      )
    )
  );

/** One activation over `host`: the bureau, and its session Bindings with a filer that `filing` stands in for. */
const activation = (
  host: Plugin.Context,
  filing: Effect.Effect<void> = Effect.void,
  sealed: Parameters<typeof bindings>[1] = () => Effect.void
) =>
  Effect.gen(function* built() {
    const services = yield* bureauServices(host);

    const binding = yield* bindings(() => filing, sealed).pipe(
      Effect.provide(services)
    );

    return { binding, services };
  });

/** Stores `seal` with an empty ledger. */
const stored = (seal: Seal) =>
  Records.use((store) =>
    store.create(seal.id, store.saveBoth(seal, emptyLedger))
  );

/** A review owned by `owner`, open unless `reported`. */
const review = (owner: SessionId, reported = false) =>
  bareSeal({
    budgetMinutes: 60,
    createdAt: T0,
    deadline: DateTime.add(T0, { minutes: 60 }),
    host: stateDir,
    id: freshId(),
    ownerSession: owner,
    ...(reported && { reportedAt: DateTime.add(T0, { minutes: 5 }) }),
  });

/** Waits, in real time, until `check` holds. */
const eventually = (check: () => boolean) =>
  Effect.gen(function* poll() {
    for (let tries = 0; tries < 400 && !check(); tries += 1) {
      yield* Effect.promise(() => delay(5));
    }

    return check();
  });

test("Binding Office carries request values that the host decoder rejects", () =>
  runPromise(
    Effect.gen(function* optionalIngress() {
      const { host, plant } = sharedHost();
      const lead = SessionIdSchema.make("ses_ingress-conflict");
      const seal = review(lead);
      const { binding, services } = yield* activation(host);
      const actor = Actor.make({ agent: "directorate_liaison", session: lead });

      yield* stored(seal).pipe(Effect.provide(services));
      yield* SessionHints.use((hints) => hints.hintSeal(lead, seal.id)).pipe(
        Effect.provide(services)
      );
      plant(lead, seal.id);

      const decode = Schema.decodeUnknownEffect(SealInputSchema);

      const check = Effect.fnUntraced(function* check(
        request: Parameters<typeof binding.start>[1],
        key: string
      ) {
        const badInput = yield* Effect.flip(decode(request));
        assert.ok(badInput.message.endsWith(`["${key}"]`));

        const failure = yield* Effect.flip(binding.start(actor, request));

        assert.ok(
          failure instanceof ReviewConflict,
          `Binding must reach active-review policy for ${key}, not ${failure.name}`
        );
        assert.ok(failure.message.includes(seal.id));
      });

      assert.deepEqual(yield* decode({}), {});
      assert.deepEqual(yield* decode({ target: { kind: "local" } }), {
        target: { kind: "local" },
      });

      const wrongBudget = {};
      Object.defineProperty(wrongBudget, "budget_minutes", {
        enumerable: true,
        value: -5,
      });
      yield* check(wrongBudget, "budget_minutes");

      for (const key of [
        "abandon",
        "budget_minutes",
        "mode",
        "panel",
        "panel_models",
        "question",
        "recheck",
        "repo",
        "resume",
        "scope",
        "ship",
        "target",
      ]) {
        const request = {};
        Object.defineProperty(request, key, {
          enumerable: true,
          value: undefined,
        });
        yield* check(request, key);
      }

      for (const key of ["base", "commit", "head", "paths", "pr"]) {
        const request = yield* decode({ target: { kind: "local" } });
        assert.ok(request.target);
        Object.defineProperty(request.target, key, {
          enumerable: true,
          value: undefined,
        });
        yield* check(request, key);
      }
    }).pipe(Effect.scoped)
  ));

test("Binding publishes a resumed review with a carried optional key that raw seal input rejects", () =>
  runPromise(
    Effect.gen(function* resumeWithPresentOptional() {
      const { host, marker } = sharedHost();
      const lead = SessionIdSchema.make("ses_ingress-optional");
      const seal = review(lead);
      const { binding, services } = yield* activation(host);

      yield* stored(seal).pipe(Effect.provide(services));

      const request = { resume: seal.id };
      Object.defineProperty(request, "question", {
        enumerable: true,
        value: undefined,
      });

      const decodeHost = Schema.decodeUnknownEffect(SealInputSchema);

      assert.deepEqual(yield* decodeHost({ resume: seal.id }), {
        resume: seal.id,
      });
      const badInput = yield* Effect.flip(decodeHost(request));
      assert.equal(badInput.message, 'Expected string\n  at ["question"]');

      const actor = Actor.make({ agent: "directorate_liaison", session: lead });
      const result = yield* binding.start(actor, request);

      assert.ok(result.includes(`Resumed containment \`${seal.id}\``));
      assert.ok(
        marker(lead)?.startsWith(
          `Active Directorate containment seal ${seal.id}`
        )
      );
      assert.ok(Object.hasOwn(request, "question"));
    }).pipe(Effect.scoped)
  ));

test("an old review's epilogue in one activation cannot erase the newer review's marker another activation wrote", () =>
  runPromise(
    Effect.gen(function* acrossActivations() {
      const { holdList, host, marker, plant } = sharedHost();
      const lead = SessionIdSchema.make("ses_markers-lead");
      const other = SessionIdSchema.make("ses_markers-other");
      const first = yield* activation(host);
      const second = yield* activation(host);
      const old = review(lead, true);
      const newer = review(other);

      const handover = yield* Deferred.make<true>();

      const firstClaims = yield* WriterClaims.pipe(
        Effect.provide(first.services)
      );

      const { claim } = firstClaims;

      const observeClaim: typeof claim = (key, holder, stepDown) =>
        claim(
          key,
          holder,
          key === bindingClaim(lead)
            ? () => {
                const stopped = stepDown();
                Deferred.doneUnsafe(handover, Effect.succeed(true));

                return stopped;
              }
            : stepDown
        );

      const spy = spyOn(firstClaims, "claim").mockImplementation(observeClaim);
      onTestFinished(() => spy.mockRestore());

      yield* stored(old).pipe(Effect.provide(first.services));
      yield* stored(newer).pipe(Effect.provide(first.services));
      plant(lead, old.id);

      // The old review's epilogue, in the first activation: its owner's marker is read, and held there.
      const entered = yield* Deferred.make<true>();
      const release = yield* Deferred.make<true>();
      holdList(entered, release);

      const closing = yield* SessionMarkers.use((markers) =>
        markers.close(old)
      ).pipe(Effect.provide(first.services), Effect.forkChild);

      yield* Deferred.await(entered);

      // The second activation's Binding takes the newer review over for the same session and records it.
      const taking = yield* second.binding
        .start(Actor.make({ agent: "directorate_liaison", session: lead }), {
          resume: newer.id,
        })
        .pipe(Effect.provide(second.services), Effect.forkChild);

      // The epilogue owns the marker until the second activation asks its Binding to step down.
      // A start that bypasses that handover can instead finish writing the newer marker first.
      const beforeRelease = yield* Effect.raceFirst(
        Deferred.await(handover),
        Fiber.join(taking)
      ).pipe(
        Effect.map(() => marker(lead)),
        Effect.ensuring(Deferred.succeed(release, true))
      );

      yield* Fiber.join(taking);
      yield* Fiber.join(closing);

      assert.equal(
        beforeRelease,
        `Active Directorate containment seal ${old.id}`,
        "the old review keeps its marker while its epilogue holds the Binding"
      );
      assert.ok(
        yield* eventually(() => marker(lead)?.includes(newer.id) === true),
        "the newer review's marker stays"
      );
      assert.equal(
        yield* SessionHints.use((hints) => hints.sealHint(lead)).pipe(
          Effect.provide(first.services)
        ),
        newer.id,
        "every activation is routed to it: the Binding hints it process-wide"
      );
    }).pipe(Effect.scoped)
  ));

test("close releases hints and compares markers inline only until the Binding clearer registers", async () => {
  await runPromise(
    Effect.gen(function* closeWithoutBinding() {
      const { host, marker, plant } = sharedHost();
      const services = yield* bureauServices(host);
      const markers = yield* SessionMarkers.pipe(Effect.provide(services));
      const hints = yield* SessionHints.pipe(Effect.provide(services));
      const owner = SessionIdSchema.make("ses_markers-no-binding");
      const closing = review(owner, true);
      const other = review(owner);

      plant(owner, other.id);
      yield* markers.close(closing);
      assert.equal(
        marker(owner),
        `Active Directorate containment seal ${other.id}`,
        "a different owner marker survives close without a Binding clearer"
      );

      plant(owner, closing.id);
      yield* hints.hintSeal(owner, closing.id);
      yield* markers.close(closing);
      assert.equal(
        marker(owner),
        undefined,
        "the matching owner marker is removed without a Binding clearer"
      );
      assert.equal(yield* hints.sealHint(owner), undefined);

      const notified =
        yield* Deferred.make<
          readonly [SessionId, SealId, SealId | undefined]
        >();

      yield* markers.clearWith((session, seal) =>
        Effect.gen(function* receiveClear() {
          const hint = yield* hints.sealHint(session);

          yield* Deferred.succeed(notified, [session, seal, hint]);
        })
      );

      plant(owner, closing.id);
      yield* hints.hintSeal(owner, closing.id);
      yield* markers.close(closing);

      assert.equal(
        yield* Deferred.isDone(notified),
        true,
        "close uses the installed receiver"
      );
      assert.deepEqual(
        yield* Deferred.await(notified),
        [owner, closing.id, undefined],
        "the installed receiver gets the exact session and seal after hint release"
      );
      assert.equal(
        marker(owner),
        `Active Directorate containment seal ${closing.id}`,
        "close does not clear the marker itself after registration"
      );
    }).pipe(Effect.scoped)
  );
});

test("a marker clear asked while the session's Binding is changing its review is applied once the change is done", () =>
  runPromise(
    Effect.gen(function* midChange() {
      const { host, marker, plant } = sharedHost();
      const lead = SessionIdSchema.make("ses_markers-mid");
      const filing = yield* Deferred.make<true>();
      const filed = yield* Deferred.make<true>();

      const { binding, services } = yield* activation(
        host,
        Deferred.succeed(filing, true).pipe(
          Effect.andThen(Deferred.await(filed)),
          Effect.asVoid
        )
      );

      const prior = review(lead);
      const next = review(lead);

      yield* stored(prior).pipe(Effect.provide(services));
      yield* stored(next).pipe(Effect.provide(services));
      plant(lead, prior.id);

      // A replacement a stop interrupted after its new review committed: the Binding finishes it, filing the prior.
      mkdirSync(path.join(stateDir, ".bindings"), { recursive: true });
      writeFileSync(
        path.join(stateDir, ".bindings", `${encodeURIComponent(lead)}.json`),
        yield* Schema.encodeEffect(Schema.fromJsonString(BindingIntent))(
          BindingIntent.make({
            kind: "replace",
            link: "none",
            priorOwner: lead,
            priorSeal: prior.id,
            proposed: next.id,
            session: lead,
            version: 1,
          })
        )
      );

      const recovering = yield* binding.repairPendingIntents.pipe(
        Effect.provide(services),
        Effect.forkChild
      );

      yield* Deferred.await(filing);

      // Mid-change (retiring the prior review), a review of the session's closes and asks its marker cleared.
      yield* SessionMarkers.use((markers) =>
        markers.close(Seal.make({ ...next, reportedAt: T0 }))
      ).pipe(Effect.provide(services));
      yield* Effect.promise(() => delay(50));
      assert.ok(marker(lead)?.includes(prior.id), "not applied mid-change");

      // The change records the new review; the clear, applied after it, finds the marker naming it and removes it.
      yield* Deferred.succeed(filed, true);
      yield* Fiber.join(recovering);

      assert.ok(
        yield* eventually(() => marker(lead) === undefined),
        "applied once the change was done"
      );
    }).pipe(Effect.scoped)
  ));

test("a session's Binding coming up with no change pending rebuilds the session's hint from its marker, and clears a marker left on a reported review", () =>
  runPromise(
    Effect.gen(function* rehinted() {
      const shared = sharedHost();
      const { services } = yield* activation(shared.host);
      const claims = yield* SessionHints.pipe(Effect.provide(services));
      const markers = yield* SessionMarkers.pipe(Effect.provide(services));
      const stale = SessionIdSchema.make("ses_rehint-stale");
      const live = SessionIdSchema.make("ses_rehint-live");

      // A marker a cut-off clear left on a reported review, with its hint; and an open review's marker with no hint.
      const reported = review(stale, true);
      const open = review(live);
      const told = [review(stale, true), review(live, true)];

      for (const seal of [reported, open, ...told]) {
        yield* stored(seal).pipe(Effect.provide(services));
      }

      shared.plant(stale, reported.id);
      yield* claims.hintSeal(stale, reported.id);
      shared.plant(live, open.id);

      // Each session's Binding comes up to clear another review's marker: it has no change pending.
      for (const seal of told) {
        yield* markers.close(seal);
      }

      assert.ok(
        yield* eventually(() => shared.marker(stale) === undefined),
        "the marker left on the reported review is cleared"
      );
      assert.equal(yield* claims.sealHint(stale), undefined);
      assert.ok(
        yield* eventually(() => shared.marker(live) !== undefined),
        "the open review's marker stays"
      );
      let hinted = yield* claims.sealHint(live);

      for (let tries = 0; tries < 400 && hinted !== open.id; tries += 1) {
        yield* Effect.promise(() => delay(5));
        hinted = yield* claims.sealHint(live);
      }

      assert.equal(
        hinted,
        open.id,
        "the session is hinted to the open review again"
      );
    }).pipe(Effect.scoped)
  ));

test("an unreported recheck source is rejected before looking up the active prior", () =>
  runPromise(
    Effect.gen(function* rejectedRecheck() {
      const session = SessionIdSchema.make("ses_recheck-validation");
      const source = review(session);
      const prior = review(session);
      let lookedUpPrior = false;

      const error = yield* createEffectActor(validateLogic, {
        input: {
          requestId: RequestIdSchema.make("invalid-recheck"),
          session,
          start: {
            actor: Actor.make({ agent: "directorate_liaison", session }),
            request: { recheck: source.id },
          },
        },
      }).pipe(
        Effect.flatMap(join),
        Effect.flip,
        Effect.provide([
          Layer.effect(BindingCancellationLatches, activationLatches),
          Layer.mock(BindingReplies, {
            deadline: "1 minute",
            reply: () => Effect.succeed(true),
          }),
          Layer.mock(Records, {
            load: () => Effect.succeed(source),
            root: stateDir,
          }),
          Layer.mock(SessionRouting, {
            active: () =>
              Effect.sync(() => {
                lookedUpPrior = true;

                return prior;
              }),
          }),
        ])
      );

      assert.equal(
        lookedUpPrior,
        false,
        "rejected recheck never looks up prior"
      );
      assert.ok(
        Schema.is(ReviewConflict)(error),
        "recheck rejects with conflict"
      );
    }).pipe(Effect.scoped)
  ));

test("no-intent recovery times out the recorded marker, not the stored seal lookup", () =>
  runPromise(
    Effect.gen(function* recoveryDeadline() {
      const session = SessionIdSchema.make("ses_rehint-deadline");
      const seal = review(session);
      const markerStarted = yield* Deferred.make<true>();
      const sealLookupStarted = yield* Deferred.make<true>();
      let markerInterrupted = false;
      let hinted: SealId | undefined;

      const recover = (
        recordedMarker: SessionMarkers["Service"]["recordedMarker"],
        find: Records["Service"]["find"]
      ) =>
        createEffectActor(recoverLogic, { input: { session } }).pipe(
          Effect.flatMap(join),
          Effect.provide([
            NodeFileSystem.layer,
            NodePath.layer,
            Layer.mock(Records, {
              find,
              root: path.join(stateDir, "no-intent-deadline"),
            }),
            Layer.mock(SessionHints, {
              hintSeal: (_, id) =>
                Effect.sync(() => {
                  hinted = id;
                }),
              sealHint: () => Effect.undefined,
            }),
            Layer.mock(SessionMarkers, { recordedMarker }),
          ]),
          Effect.forkChild
        );

      const readingMarker = yield* recover(
        () =>
          Deferred.succeed(markerStarted, true).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                markerInterrupted = true;
              })
            )
          ),
        () => Effect.die("a timed-out marker cannot drive a seal lookup")
      );

      yield* Deferred.await(markerStarted);
      yield* TestClock.adjust("9 seconds");
      assert.equal(
        markerInterrupted,
        false,
        "marker read survives before its deadline"
      );
      yield* TestClock.adjust("1 second");
      assert.equal(
        markerInterrupted,
        true,
        "recorded marker stops at ten seconds"
      );
      yield* Fiber.join(readingMarker);

      const readingSeal = yield* recover(
        () => Effect.succeed(seal.id),
        () =>
          Deferred.succeed(sealLookupStarted, true).pipe(
            Effect.andThen(Effect.sleep("11 seconds")),
            Effect.as(seal)
          )
      );

      yield* Deferred.await(sealLookupStarted);
      yield* TestClock.adjust("10 seconds");
      assert.equal(
        readingSeal.pollUnsafe(),
        undefined,
        "stored seal lookup outlives marker deadline"
      );
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(readingSeal);
      assert.equal(
        hinted,
        seal.id,
        "the late readable seal still rebuilds the hint"
      );
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  ));

const persistIntent = (intent: BindingIntent) => {
  const dir = path.join(stateDir, ".bindings");
  const file = path.join(dir, `${encodeURIComponent(intent.session)}.json`);
  const text = Schema.encodeSync(Schema.fromJsonString(BindingIntent))(intent);

  mkdirSync(dir, { recursive: true });
  writeFileSync(file, text);

  return file;
};

const workspace = (workspaceID: string) =>
  Schema.decodeEffect(Location.Info)({
    directory: stateDir,
    project: { canonical: stateDir, directory: stateDir, id: ProjectID.global },
    workspaceID,
  });

test("boot distinguishes workspaces sharing the same Location directory", () =>
  runPromise(
    Effect.gen(function* workspaceBoot() {
      const { host, marker } = sharedHost();
      const owner = SessionIdSchema.make("ses_workspace-boot");
      const seal = review(owner);

      const home = yield* workspace("wrk_binding-home");
      const other = yield* workspace("wrk_binding-other");
      const foreign = yield* activation({ ...host, location: other });
      yield* stored(seal).pipe(Effect.provide(foreign.services));

      const file = persistIntent(
        BindingIntent.make({
          kind: "repair",
          link: "none",
          location: hostLocationKey(home),
          proposed: seal.id,
          session: owner,
          version: 1,
        })
      );

      const intended = readFileSync(file, "utf-8");
      yield* foreign.binding.repairPendingIntents.pipe(
        Effect.provide(foreign.services)
      );
      assert.ok(
        existsSync(file),
        "foreign workspace does not claim the intent"
      );
      assert.equal(readFileSync(file, "utf-8"), intended);
      assert.equal(marker(owner), undefined);

      const local = yield* activation({ ...host, location: home });
      yield* local.binding.repairPendingIntents.pipe(
        Effect.provide(local.services)
      );
      assert.ok(marker(owner)?.includes(seal.id));
      assert.equal(existsSync(file), false);
    }).pipe(Effect.scoped)
  ));

const recoveredKickoff = Effect.fnUntraced(function* recoveredKickoff(
  storedShipId: string,
  expectedShipId?: string
) {
  const { host, marker } = sharedHost();
  const lead = SessionIdSchema.make(`ses_recovered-kickoff-${storedShipId}`);
  const seal = review(lead);

  const entered =
    yield* Deferred.make<Parameters<Parameters<typeof bindings>[1]>>();

  const release = yield* Deferred.make<true>();

  const { binding, services } = yield* activation(
    host,
    Effect.void,
    (...notice) =>
      Deferred.succeed(entered, notice).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.asVoid
      )
  );

  yield* stored(seal).pipe(Effect.provide(services));

  const dir = path.join(stateDir, ".bindings");
  const file = path.join(dir, `${encodeURIComponent(lead)}.json`);

  const text = yield* Schema.encodeEffect(Schema.fromJsonString(BindingIntent))(
    BindingIntent.make({
      kind: "repair",
      link: "ship",
      proposed: seal.id,
      scope: "branch",
      session: lead,
      ship: storedShipId,
      version: 1,
    })
  );

  mkdirSync(dir, { recursive: true });
  writeFileSync(file, text);

  const recovering = yield* binding.repairPendingIntents.pipe(
    Effect.provide(services),
    Effect.forkChild
  );

  yield* Effect.gen(function* proveWait() {
    const notice = yield* Effect.raceFirst(
      Deferred.await(entered),
      Fiber.join(recovering).pipe(Effect.as("skipped Ship" as const))
    );

    assert.ok(Array.isArray(notice), "the stored kickoff must notify Ship");
    assert.equal(notice.length, 3);
    assert.equal(notice[0].id, seal.id);
    assert.equal(notice[1], expectedShipId);
    assert.equal(notice[2], "branch");
    assert.ok(marker(lead)?.includes(seal.id), "marks before notifying Ship");
    assert.equal(
      readFileSync(file, "utf-8"),
      text,
      "keeps the intent while Ship is held"
    );
  }).pipe(Effect.ensuring(Deferred.succeed(release, true)));

  yield* Fiber.join(recovering);
  assert.equal(existsSync(file), false, "clears the intent after Ship returns");
}, Effect.scoped);

test("recovered kickoffs pass the exact Ship id and scope and await Ship before clearing the intent", () =>
  runPromise(
    recoveredKickoff("not-a-uuid").pipe(
      Effect.andThen(
        recoveredKickoff(
          "6f0c2b1e-3d4a-4c5b-9e8f-7a6b5c4d3e2f",
          "6f0c2b1e-3d4a-4c5b-9e8f-7a6b5c4d3e2f"
        )
      )
    )
  ));

test("recovery clears a lost takeover, but retains an intent when unreported prior custody moved", () =>
  runPromise(
    Effect.gen(function* recoverChangedCustody() {
      const { host, marker } = sharedHost();
      const lost = SessionIdSchema.make("ses_recovery-lost-takeover");
      const held = SessionIdSchema.make("ses_recovery-retain-conflict");
      const other = SessionIdSchema.make("ses_recovery-new-owner");
      const lostPrior = review(lost);
      const lostProposed = review(other);
      const heldPrior = review(other);
      const heldProposed = review(held);
      const filed: string[] = [];

      const { binding, services } = yield* activation(
        host,
        Effect.sync(() => {
          filed.push("filed");
        })
      );

      for (const seal of [lostPrior, lostProposed, heldPrior, heldProposed]) {
        yield* stored(seal).pipe(Effect.provide(services));
      }

      const lostFile = persistIntent(
        BindingIntent.make({
          kind: "takeover",
          link: "none",
          priorOwner: lost,
          priorSeal: lostPrior.id,
          proposed: lostProposed.id,
          session: lost,
          version: 1,
        })
      );

      const heldFile = persistIntent(
        BindingIntent.make({
          kind: "replace",
          link: "none",
          priorOwner: held,
          priorSeal: heldPrior.id,
          proposed: heldProposed.id,
          session: held,
          version: 1,
        })
      );

      const kept = readFileSync(heldFile, "utf-8");
      yield* binding.repairPendingIntents.pipe(Effect.provide(services));

      assert.equal(
        existsSync(lostFile),
        false,
        "a lost takeover discards its intent"
      );
      assert.equal(
        marker(lost),
        undefined,
        "a lost takeover does not write its marker"
      );
      assert.ok(
        existsSync(heldFile),
        "unreported prior custody conflict retains the intent"
      );
      assert.equal(
        readFileSync(heldFile, "utf-8"),
        kept,
        "unreported prior custody conflict retains its bytes"
      );
      assert.equal(
        marker(held),
        undefined,
        "a conflicted replacement does not write its marker"
      );
      assert.deepEqual(filed, [], "neither operation files a prior review");
    }).pipe(Effect.scoped)
  ));
