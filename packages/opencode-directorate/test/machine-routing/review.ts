import assert from "node:assert/strict";
import { test } from "node:test";

import { createEffectActor, createEffectLogic, waitFor } from "@xstate/effect";
import { Arbitrary, DateTime, Deferred, Effect } from "effect";
import { TestClock } from "effect/testing";
import { getInitialMicrosteps } from "xstate";
import type { InputFrom } from "xstate";

import { Actor } from "../../src/feature/agents/agent.ts";
import { Dispatch } from "../../src/feature/dispatch/lifecycle.ts";
import { CallIdSchema, SessionIdSchema } from "../../src/platform/host-id.ts";
import { RequestIdSchema } from "../../src/platform/reply-channel.ts";
import { currentEpochMillis, EpochMillis } from "../../src/platform/stored.ts";
import { StoreVersion } from "../../src/records/records.ts";
import { ProseSchema, ToolCall } from "../../src/seal/door.ts";
import { Seal } from "../../src/seal/record.ts";
import { RecoveryProducer } from "../../src/workflow/review/foreign-recovery.ts";
import { reviewMachine } from "../../src/workflow/review/machine/machine.ts";
import {
  committedSeal,
  tookOriginFrom,
} from "../../src/workflow/review/machine/selectors.ts";
import {
  EpilogueOutputSchema,
  FilingInputSchema,
  ForeignOutcomeSchema,
  FreshInputSchema,
  FreshOutputSchema,
  IdInputSchema,
  LineAnswerSchema,
  ProbeOutputSchema,
  RefreshInputSchema,
  RequestInputSchema,
  SealInputSchema,
  SettingsOutputSchema,
  TransactedSchema,
} from "../../src/workflow/review/protocol.ts";
import type {
  ForeignTurnSchema,
  ReviewRecoveryTurnSchema,
} from "../../src/workflow/review/protocol.ts";
import { reviewStart } from "../arbitraries.ts";
import { bareSeal } from "../fixtures.ts";
import { runPromise } from "../logs.ts";
import { checkInput, coverage, observe } from "../machine-routing.ts";

const start = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
const at = EpochMillis.make(DateTime.toEpochMillis(start));
const deadline = DateTime.add(start, { minutes: 10 });
const version = StoreVersion.make({ commit: null, ledger: null, seal: null });
const parent = SessionIdSchema.make("ses_routing_liaison");
const owner = Actor.make({ agent: "directorate_liaison", session: parent });
const request = RequestIdSchema.make;
const openSeal = bareSeal({ createdAt: start, deadline, ownerSession: parent });

const inFlight = Dispatch.make({
  agent: "directorate_auditor",
  call: CallIdSchema.make("before-gap"),
  prompt: "Check the region.",
  session: SessionIdSchema.make("ses_running_audit"),
  startedAt: start,
  status: "running",
});

const restoredInput = (seal: Seal, now = at) => ({
  at: now,
  capture: undefined,
  holder: request("routing-review:recovery-holder:1"),
  id: seal.id,
  loadedAt: now,
  owed: false,
  quiet: true,
  seal,
  version,
});

const workIdle = (snapshot: {
  matches: (path: "open.work.idle" | "closing.idle") => boolean;
}) => snapshot.matches("open.work.idle") || snapshot.matches("closing.idle");

test("routing: Review preserves commit, admits dedicated commands, and witnesses each leaf", () =>
  runPromise(
    Effect.gen(function* reviewRouting() {
      const witness = coverage(reviewMachine, [
        "restore",
        "open.window.classify",
      ]);

      const captured = yield* Deferred.make<true>();
      const epilogue = yield* Deferred.make<true>();
      const settings = yield* Deferred.make<true>();
      const finishCommit = yield* Deferred.make<true>();
      const reconciled = yield* Deferred.make<true>();
      const finishWake = yield* Deferred.make<true>();
      const foreignTurn = yield* Deferred.make<typeof ForeignTurnSchema.Type>();

      const lifetimeTurn =
        yield* Deferred.make<typeof ReviewRecoveryTurnSchema.Type>();

      const commit = request("committing-request");
      const closingWriteId = request("closing-write");
      const latch = yield* Deferred.make<typeof RequestIdSchema.Type>();
      const lines = yield* Deferred.make<typeof LineAnswerSchema.Type>();
      const lineAnswers: (typeof LineAnswerSchema.Type)[] = [];
      const replies: (typeof RequestIdSchema.Type)[] = [];
      const operations: string[] = [];

      const producer = reviewStart.pipe(
        Arbitrary.filter(({ capture }) => capture.capture.length > 0)
      );

      const [generated] = yield* Arbitrary.sampleEffect(producer, {
        count: 1,
        seed: "routing:review",
        size: 4,
      });

      assert.ok(generated);

      const unchanged = TransactedSchema.make({
        at,
        outcome: "unchanged",
        seal: undefined,
        version: undefined,
      });

      const committedRecord = Seal.make({
        ...openSeal,
        children: [inFlight],
        refreshes: 1,
      });

      const committed = TransactedSchema.make({
        at,
        outcome: "revised",
        seal: committedRecord,
        version,
      });

      const transacting = createEffectLogic({
        effect: ({ input }) =>
          Effect.gen(function* transact() {
            assert.equal(input.id, openSeal.id);

            if (input.requestId === commit) {
              yield* Deferred.await(finishCommit);
              operations.push("committed");
              replies.push(input.requestId);

              return committed;
            }

            assert.equal(input.requestId, closingWriteId);
            replies.push(input.requestId);

            return unchanged;
          }),
        schemas: { input: RequestInputSchema, output: TransactedSchema },
      });

      const machine = reviewMachine.provide({
        actions: {
          line: ({ line, requestIds, served }) =>
            Effect.gen(function* lineAnswer() {
              const value = LineAnswerSchema.make({ line, requestIds, served });
              lineAnswers.push(value);
              yield* Deferred.succeed(lines, value);
            }),
          trip: ({ requestId }) =>
            Deferred.succeed(latch, requestId).pipe(Effect.asVoid),
        },
        actors: {
          capture: createEffectLogic({
            effect: ({ input }) => {
              assert.equal(input.id, generated.capture.id);
              assert.equal(input.requestId, generated.capture.capture);

              return Deferred.await(captured).pipe(
                Effect.andThen(currentEpochMillis),
                Effect.map((endedAt) =>
                  TransactedSchema.make({
                    ...unchanged,
                    at: endedAt,
                    outcome: "cancelled",
                  })
                )
              );
            },
            schemas: { input: RequestInputSchema, output: TransactedSchema },
          }),
          epilogue: createEffectLogic({
            effect: Deferred.await(epilogue).pipe(Effect.asVoid),
            schemas: { input: SealInputSchema, output: EpilogueOutputSchema },
          }),
          file: createEffectLogic({
            effect: ({ input }) =>
              Effect.sync(() => {
                assert.equal(input.id, openSeal.id);
                assert.ok(input.filing);

                if (input.filing.requestId !== undefined) {
                  replies.push(input.filing.requestId);
                }

                return unchanged;
              }),
            schemas: { input: FilingInputSchema, output: TransactedSchema },
          }),
          fresh: createEffectLogic({
            effect: currentEpochMillis.pipe(
              Effect.map((now) =>
                FreshOutputSchema.make({ at: now, changed: false })
              )
            ),
            schemas: { input: FreshInputSchema, output: FreshOutputSchema },
          }),
          probe: createEffectLogic({
            effect: Effect.succeed(true),
            schemas: { input: SealInputSchema, output: ProbeOutputSchema },
          }),
          reconcile: createEffectLogic({
            effect: ({ input }) =>
              Effect.gen(function* reconcile() {
                assert.equal(input.id, openSeal.id);
                assert.deepEqual(input.seal, committedRecord);
                operations.push("reconciled");
                yield* Deferred.succeed(reconciled, true);

                return unchanged;
              }),
            schemas: { input: SealInputSchema, output: TransactedSchema },
          }),
          refresh: createEffectLogic({
            effect: ({ input }) =>
              Effect.sync(() => {
                assert.equal(input.id, openSeal.id);
                assert.ok(input.refresh);
                replies.push(input.refresh.requestId);

                return unchanged;
              }),
            schemas: { input: RefreshInputSchema, output: TransactedSchema },
          }),
          restore: createEffectLogic({
            effect: Effect.succeed(unchanged),
            schemas: { input: IdInputSchema, output: TransactedSchema },
          }),
          settings: createEffectLogic({
            effect: Deferred.await(settings).pipe(
              Effect.as(
                SettingsOutputSchema.make({
                  frozen: true,
                  line: "routing settings",
                })
              )
            ),
            schemas: { input: SealInputSchema, output: SettingsOutputSchema },
          }),
          transact: transacting,
          wake: createEffectLogic({
            effect: Deferred.await(finishWake).pipe(Effect.as(unchanged)),
            schemas: { input: SealInputSchema, output: TransactedSchema },
          }),
        },
      });

      const begin = Effect.fnUntraced(function* begin(
        input: InputFrom<typeof reviewMachine>
      ) {
        checkInput(reviewMachine, input);

        const actor = yield* createEffectActor(machine, { input }).pipe(
          Effect.provideService(RecoveryProducer, {
            own: (turn) =>
              Deferred.succeed(lifetimeTurn, turn).pipe(
                Effect.andThen(Effect.never)
              ),
            start: (turn) =>
              Deferred.succeed(foreignTurn, turn).pipe(Effect.asVoid),
          })
        );

        const trace = observe(actor, witness);
        yield* Effect.addFinalizer(() => Effect.sync(trace.close));
        const initial = getInitialMicrosteps(machine, input);

        const assertEdge = (source: string, target: string) =>
          witness.edge(initial, source, target);

        const assertClean = () => {
          trace.assertNoRejections();
          assert.deepEqual(
            trace
              .transitions()
              .filter(({ event }) => event.type === "xstate.error.actor"),
            [],
            "no Review invoke should take its error edge"
          );
        };

        return { actor, assertClean, assertEdge, trace };
      });

      const report = (id: string) => ({
        call: ToolCall.make({
          actor: owner,
          callers: "owner",
          reported: "shown",
          tool: "directorate_report",
        }),
        prose: ProseSchema.make({}),
        requestId: request(id),
        type: "REPORT" as const,
      });

      const refresh = (id: string) => ({
        call: ToolCall.make({
          actor: owner,
          callers: "owner",
          tool: "directorate_refresh",
        }),
        requestId: request(id),
        type: "REFRESH" as const,
      });

      yield* TestClock.setTime(at);

      const main = yield* begin(
        restoredInput(openSeal.withDispatches([inFlight]))
      );

      assert.ok(main.actor.getSnapshot().matches("open.window.normal"));
      main.assertEdge("restore", "open");
      main.assertEdge("open.window.classify", "open.window.normal");

      const admitted = yield* main.trace.send({
        requestId: commit,
        type: "TRANSACT",
      });

      assert.ok(admitted.matches("open.work.transacting"));
      assert.equal(admitted.context.accepted, commit);
      assert.ok(
        (yield* main.trace.send({ requestId: commit, type: "cancel" })).matches(
          "open.work.transacting"
        ),
        "cancel must not exit an in-flight transaction"
      );
      assert.equal(yield* Deferred.await(latch), commit);
      const gap = yield* main.trace.send({ type: "RECONCILE" });
      assert.equal(gap.context.due.reconcile, true);
      assert.deepEqual(operations, []);
      const call = CallIdSchema.make("late-origin");
      const taken = request("take-origin");
      yield* main.trace.send({ call, parent, type: "LAUNCH" });
      assert.deepEqual(main.actor.getSnapshot().context.launches, [
        { call, parent },
      ]);

      const receipt = yield* main.trace.send({
        call,
        requestId: taken,
        type: "TAKE_ORIGIN",
      });

      assert.ok(yield* tookOriginFrom(Effect.succeed(receipt), taken));
      assert.equal(
        yield* tookOriginFrom(Effect.succeed(receipt), commit),
        false
      );
      assert.deepEqual(main.actor.getSnapshot().context.launches, []);
      const lineId = request("settings-during-write");

      const asked = yield* main.trace.send({
        requestId: lineId,
        type: "GET_SETTINGS_LINE",
      });

      assert.ok(
        asked.matches({ open: { settings: "loading", work: "transacting" } })
      );
      yield* Deferred.succeed(settings, true);
      assert.deepEqual(yield* Deferred.await(lines), {
        line: "routing settings",
        requestIds: [lineId],
        served: true,
      });
      yield* Deferred.succeed(finishCommit, true);
      yield* Deferred.await(reconciled);
      yield* waitFor(main.actor, workIdle);
      assert.deepEqual(operations, ["committed", "reconciled"]);
      assert.deepEqual(
        committedSeal(main.actor.getSnapshot()),
        committedRecord
      );
      assert.deepEqual(replies, [commit]);

      const manual = report("open-report");
      const revised = refresh("open-refresh");

      const auto = {
        abandonedBy: parent,
        reason: "new review",
        requestId: request("open-auto"),
        type: "AUTO_REPORT" as const,
      };

      for (const [event, target] of [
        [manual, "open.work.filing"],
        [auto, "open.work.filing"],
        [revised, "open.work.refreshing"],
      ] as const) {
        const accepted = yield* main.trace.send(event);
        assert.ok(
          accepted.matches(target),
          `${event.type} must enter ${target}, not the generic door`
        );
        assert.equal(accepted.context.accepted, event.requestId);
        yield* waitFor(main.actor, workIdle);
        assert.equal(replies.at(-1), event.requestId);
      }

      assert.ok(
        (yield* main.trace.send({ type: "STORE_CHANGED" })).matches(
          "open.work.restoring"
        )
      );
      yield* waitFor(main.actor, workIdle);
      assert.ok((yield* main.trace.send({ type: "YIELD" })).matches("yielded"));
      main.assertClean();

      yield* TestClock.setTime(generated.capture.at);
      const capture = yield* begin(generated.capture);

      assert.ok(capture.actor.getSnapshot().matches("capturing"));
      capture.assertEdge("restore", "capturing");
      const captureLine = request("capture-settings");
      yield* capture.trace.send({
        requestId: captureLine,
        type: "GET_SETTINGS_LINE",
      });
      yield* Deferred.succeed(captured, true);
      yield* waitFor(capture.actor, (s) => s.matches("discarded"));
      capture.assertClean();

      yield* TestClock.setTime(at);

      const closing = yield* begin(
        restoredInput(Seal.make({ ...openSeal, reportedAt: start }))
      );

      assert.ok(closing.actor.getSnapshot().matches("closing.finishing"));
      closing.assertEdge("restore", "closing");
      const closingLine = request("closing-settings");
      yield* closing.trace.send({
        requestId: closingLine,
        type: "GET_SETTINGS_LINE",
      });
      yield* Deferred.succeed(epilogue, true);
      yield* waitFor(closing.actor, workIdle);

      const closingReport = report("closing-report");
      const closingRefresh = refresh("closing-refresh");

      const closingWrite = {
        requestId: closingWriteId,
        type: "TRANSACT" as const,
      };

      for (const [event, target] of [
        [closingReport, "closing.filing"],
        [closingRefresh, "closing.refreshing"],
        [closingWrite, "closing.transacting"],
      ] as const) {
        assert.ok((yield* closing.trace.send(event)).matches(target));
        yield* waitFor(closing.actor, workIdle);
        assert.equal(replies.at(-1), event.requestId);
      }

      assert.ok(
        (yield* closing.trace.send({ type: "STORE_CHANGED" })).matches(
          "closing.restoring"
        )
      );
      yield* waitFor(closing.actor, workIdle);
      yield* TestClock.adjust("1 minute");
      yield* waitFor(closing.actor, (s) => s.matches("sealed"));
      closing.assertClean();
      assert.deepEqual(lineAnswers, [
        { line: "routing settings", requestIds: [lineId], served: true },
        { line: undefined, requestIds: [captureLine], served: false },
        { line: undefined, requestIds: [closingLine], served: false },
      ]);

      const ends = DateTime.toEpochMillis(deadline);
      const halted = Seal.make({ ...openSeal, halted: true });

      for (const [now, phase] of [
        [halted.window.drainsAt, "drain"],
        [ends, "locked"],
        [
          DateTime.toEpochMillis(DateTime.add(deadline, { minutes: 2 })),
          "overdue",
        ],
      ] as const) {
        const window = yield* begin(
          restoredInput(halted, EpochMillis.make(now))
        );

        assert.ok(
          window.actor
            .getSnapshot()
            .matches({ open: { hold: "halted", window: phase } })
        );

        window.assertEdge("open.window.classify", `open.window.${phase}`);
        yield* window.trace.send({ type: "YIELD" });
        window.assertClean();
      }

      yield* TestClock.setTime(at);

      const recovery = yield* begin({
        ...restoredInput(openSeal),
        loadedAt: EpochMillis.make(at + 1),
      });

      yield* TestClock.adjust("30 seconds");
      yield* waitFor(recovery.actor, (s) => s.matches("open.work.waking"));
      yield* Deferred.succeed(finishWake, true);
      yield* waitFor(recovery.actor, workIdle);
      yield* recovery.trace.send({ type: "YIELD" });
      recovery.assertClean();

      const foreign = yield* begin({
        ...restoredInput(openSeal.withDispatches([inFlight])),
        at: EpochMillis.make(at + 30_000),
        holder: request("routing-review:recovery-holder:2"),
        id: generated.capture.id,
        owed: true,
        quiet: false,
      });

      assert.ok(
        foreign.actor.getSnapshot().matches("open.work.reconcilingForeign")
      );
      const turn = yield* Deferred.await(foreignTurn);

      assert.notEqual(turn.id, turn.seal.id);
      assert.ok(turn.turn > 0);
      assert.equal(yield* Deferred.await(lifetimeTurn), turn.turn);
      assert.ok(
        (yield* foreign.trace.send({
          ...ForeignOutcomeSchema.make({ ...turn, result: undefined }),
          type: "RECOVERED_FOREIGN",
        })).matches("open.work.idle")
      );
      yield* foreign.trace.send({ type: "YIELD" });
      foreign.assertClean();
      assert.deepEqual(replies, [
        commit,
        manual.requestId,
        auto.requestId,
        revised.requestId,
        closingReport.requestId,
        closingRefresh.requestId,
        closingWriteId,
      ]);
      witness.assertComplete();
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  ));
