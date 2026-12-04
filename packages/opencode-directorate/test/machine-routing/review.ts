import { test } from "bun:test";
import assert from "node:assert/strict";

import { createEffectActor, createEffectLogic, waitFor } from "@xstate/effect";
import { Arbitrary, DateTime, Deferred, Effect } from "effect";
import { TestClock } from "effect/testing";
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
  writerReaders,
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
import {
  checkInput,
  coverage,
  observe,
  waitUntilQuiet,
} from "../machine-routing.ts";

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

test("routing: Review preserves commit and admits dedicated commands", () =>
  runPromise(
    Effect.gen(function* reviewRouting() {
      const witness = coverage(reviewMachine);

      const captured = yield* Deferred.make<true>();
      const epilogue = yield* Deferred.make<true>();
      const settings = yield* Deferred.make<true>();
      const finishCommit = yield* Deferred.make<true>();
      const reconciled = yield* Deferred.make<true>();
      const finishWake = yield* Deferred.make<true>();
      const waking = yield* Deferred.make<undefined>();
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
      const restored: string[] = [];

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
            effect: ({ input }) =>
              Effect.sync(() => {
                restored.push(input.id);

                return unchanged;
              }),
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
            effect: Deferred.succeed(waking, undefined).pipe(
              Effect.andThen(Deferred.await(finishWake)),
              Effect.as(unchanged)
            ),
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

        return { actor, assertClean, trace };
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

      const admitted = yield* main.trace.send({
        requestId: commit,
        type: "TRANSACT",
      });

      assert.deepEqual(yield* writerReaders.receipt(Effect.succeed(admitted)), {
        accepted: commit,
        busy: true,
      });
      yield* main.trace.send({ requestId: commit, type: "cancel" });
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

      yield* main.trace.send({
        requestId: lineId,
        type: "GET_SETTINGS_LINE",
      });

      yield* Deferred.succeed(settings, true);
      assert.deepEqual(yield* Deferred.await(lines), {
        line: "routing settings",
        requestIds: [lineId],
        served: true,
      });
      assert.deepEqual(
        replies,
        [],
        "settings are served while the write is blocked"
      );
      yield* Deferred.succeed(finishCommit, true);
      yield* Deferred.await(reconciled);
      yield* waitUntilQuiet(main.actor);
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

      for (const event of [manual, auto, revised]) {
        const accepted = yield* main.trace.send(event);
        assert.deepEqual(
          yield* writerReaders.receipt(Effect.succeed(accepted)),
          { accepted: event.requestId, busy: true }
        );
        yield* waitUntilQuiet(main.actor);
        assert.equal(replies.at(-1), event.requestId);
      }

      yield* main.trace.send({ type: "STORE_CHANGED" });
      yield* waitUntilQuiet(main.actor);
      assert.deepEqual(restored.splice(0), [openSeal.id]);
      assert.equal((yield* main.trace.send({ type: "YIELD" })).status, "done");
      main.assertClean();

      yield* TestClock.setTime(generated.capture.at);
      const capture = yield* begin(generated.capture);

      const captureLine = request("capture-settings");
      yield* capture.trace.send({
        requestId: captureLine,
        type: "GET_SETTINGS_LINE",
      });
      yield* Deferred.succeed(captured, true);
      yield* waitFor(capture.actor, (s) => s.status === "done");
      assert.equal(committedSeal(capture.actor.getSnapshot()), undefined);
      capture.assertClean();

      yield* TestClock.setTime(at);

      const closing = yield* begin(
        restoredInput(Seal.make({ ...openSeal, reportedAt: start }))
      );

      const closingLine = request("closing-settings");
      yield* closing.trace.send({
        requestId: closingLine,
        type: "GET_SETTINGS_LINE",
      });
      yield* Deferred.succeed(epilogue, true);
      yield* waitUntilQuiet(closing.actor);

      const closingReport = report("closing-report");
      const closingRefresh = refresh("closing-refresh");

      const closingWrite = {
        requestId: closingWriteId,
        type: "TRANSACT" as const,
      };

      for (const event of [closingReport, closingRefresh, closingWrite]) {
        yield* closing.trace.send(event);
        yield* waitUntilQuiet(closing.actor);
        assert.equal(replies.at(-1), event.requestId);
      }

      yield* closing.trace.send({ type: "STORE_CHANGED" });
      yield* waitUntilQuiet(closing.actor);
      assert.deepEqual(restored.splice(0), [openSeal.id]);
      yield* TestClock.adjust("1 minute");
      yield* waitFor(closing.actor, (s) => s.status === "done");
      closing.assertClean();
      assert.deepEqual(lineAnswers, [
        { line: "routing settings", requestIds: [lineId], served: true },
        { line: undefined, requestIds: [captureLine], served: false },
        { line: undefined, requestIds: [closingLine], served: false },
      ]);

      yield* TestClock.setTime(at);

      const recovery = yield* begin({
        ...restoredInput(openSeal),
        loadedAt: EpochMillis.make(at + 1),
      });

      yield* TestClock.adjust("30 seconds");
      yield* Deferred.await(waking);
      yield* Deferred.succeed(finishWake, true);
      yield* waitUntilQuiet(recovery.actor);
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

      const turn = yield* Deferred.await(foreignTurn);

      assert.notEqual(turn.id, turn.seal.id);
      assert.ok(turn.turn > 0);
      assert.equal(yield* Deferred.await(lifetimeTurn), turn.turn);
      yield* foreign.trace.send({
        ...ForeignOutcomeSchema.make({ ...turn, result: undefined }),
        type: "RECOVERED_FOREIGN",
      });
      assert.equal(foreign.actor.getSnapshot().hasTag("busy"), false);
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
