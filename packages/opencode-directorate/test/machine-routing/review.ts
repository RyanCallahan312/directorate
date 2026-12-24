import { test } from "bun:test";
import assert from "node:assert/strict";

import { createEffectActor, createEffectLogic, waitFor } from "@xstate/effect";
import { Struct, DateTime, Deferred, Effect, Queue } from "effect";
import { TestClock } from "effect/testing";
import type { InputFrom } from "xstate";

import { Actor } from "../../src/agents/agent.ts";
import { CallIdSchema, SessionIdSchema } from "../../src/platform/host-id.ts";
import { RequestIdSchema } from "../../src/platform/mailroom/reply-channel.ts";
import { EpochMillis } from "../../src/platform/stored.ts";
import { StoreVersion } from "../../src/records/records.ts";
import { reviewMachine } from "../../src/review/machine/machine.ts";
import {
  committedSeal,
  tookOriginFrom,
  writerReaders,
} from "../../src/review/machine/selectors.ts";
import {
  ClosingInputSchema,
  ClosingTurnSchema,
  FilingInputSchema,
  IdInputSchema,
  LineAnswerSchema,
  RequestInputSchema,
  SealInputSchema,
  SettingsOutputSchema,
  TransactedSchema,
} from "../../src/review/protocol.ts";
import { ProseSchema, ToolCall } from "../../src/seal/door.ts";
import { Seal } from "../../src/seal/record.ts";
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
const version = StoreVersion.make({ commit: null, ledger: null, seal: null });
const parent = SessionIdSchema.make("ses_routing_liaison");

const request = (value: Parameters<typeof RequestIdSchema.make>[0]) =>
  RequestIdSchema.make(value);

const openSeal = bareSeal({
  createdAt: start,
  deadline: DateTime.add(start, { minutes: 10 }),
  ownerSession: parent,
});

test("routing: Review keeps a write in flight while serving settings and launch origins", async () => {
  await runPromise(
    Effect.gen(function* reviewRouting() {
      const witness = coverage(reviewMachine);
      const captured = request("capture");
      const commit = request("write");
      const finishWrite = yield* Deferred.make<undefined>();
      const finishCapture = yield* Deferred.make<undefined>();
      const finishSettings = yield* Deferred.make<undefined>();
      const tripped = yield* Deferred.make<typeof RequestIdSchema.Type>();
      const lines = yield* Queue.unbounded<typeof LineAnswerSchema.Type>();
      const filings = yield* Queue.unbounded<string>();
      const restored = yield* Queue.unbounded<typeof openSeal.id>();

      const changed = Seal.make(
        Struct.assign(openSeal, { fingerprint: "committed" } as const)
      );

      const reported = Seal.make(Struct.assign(changed, { reportedAt: start }));

      const unchanged = TransactedSchema.make({
        at,
        seal: undefined,
        version: undefined,
      });

      const machine = reviewMachine.provide({
        actions: {
          line: (answer) =>
            Queue.offer(lines, LineAnswerSchema.make(answer)).pipe(
              Effect.asVoid
            ),
          trip: ({ requestId }) =>
            Deferred.succeed(tripped, requestId).pipe(Effect.asVoid),
        },
        actors: {
          file: createEffectLogic({
            effect: ({ input }) => {
              assert.equal(input.id, openSeal.id);

              return Queue.offer(filings, input.filing.requestId).pipe(
                Effect.as(
                  TransactedSchema.make({ at, seal: reported, version })
                )
              );
            },
            schemas: { input: FilingInputSchema },
          }),
          finish: createEffectLogic({
            effect: ({ input }) =>
              ClosingTurnSchema.match(input.turn, {
                Epilogue: () => Effect.undefined,
                File: ({ filing }) =>
                  Queue.offer(filings, filing.requestId).pipe(
                    Effect.as(unchanged)
                  ),
                Restore: ({ id }) =>
                  Queue.offer(restored, id).pipe(Effect.as(unchanged)),
                Transact: () => Effect.succeed(unchanged),
              }),
            schemas: { input: ClosingInputSchema },
          }),
          restore: createEffectLogic({
            effect: ({ input }) =>
              Queue.offer(restored, input.id).pipe(Effect.as(unchanged)),
            schemas: { input: IdInputSchema },
          }),
          settings: createEffectLogic({
            effect: Deferred.await(finishSettings).pipe(
              Effect.as({ frozen: true, line: "routing settings" })
            ),
            schemas: { input: SealInputSchema, output: SettingsOutputSchema },
          }),
          transact: createEffectLogic({
            effect: ({ input }) => {
              assert.equal(input.id, openSeal.id);

              if (input.requestId === captured) {
                return Deferred.await(finishCapture).pipe(Effect.as(unchanged));
              }

              assert.equal(input.requestId, commit);

              return Deferred.await(finishWrite).pipe(
                Effect.as(TransactedSchema.make({ at, seal: changed, version }))
              );
            },
            schemas: { input: RequestInputSchema },
          }),
        },
      });

      const begin = Effect.fnUntraced(function* begin(
        input: InputFrom<typeof reviewMachine>
      ) {
        checkInput(reviewMachine, input);
        const actor = yield* createEffectActor(machine, { input });
        const trace = observe(actor, witness);
        yield* Effect.addFinalizer(() => Effect.sync(trace.close));

        return { actor, trace };
      });

      yield* TestClock.setTime(at);

      const { actor, trace } = yield* begin({
        at,
        capture: undefined,
        id: openSeal.id,
        seal: openSeal,
        version,
      });

      const admitted = yield* trace.send({
        requestId: commit,
        type: "TRANSACT",
      });

      assert.deepEqual(yield* writerReaders.receipt(Effect.succeed(admitted)), {
        accepted: commit,
        busy: true,
      });
      yield* trace.send({ requestId: commit, type: "cancel" });
      assert.equal(yield* Deferred.await(tripped), commit);

      const call = CallIdSchema.make("late-origin");
      const origin = request("take-origin");
      yield* trace.send({ call, parent, type: "LAUNCH" });
      assert.deepEqual(actor.getSnapshot().context.launches, [
        { call, parent },
      ]);

      const taken = yield* trace.send({
        call,
        requestId: origin,
        type: "TAKE_ORIGIN",
      });

      assert.ok(yield* tookOriginFrom(Effect.succeed(taken), origin));
      assert.deepEqual(taken.context.launches, []);

      const asking = [request("settings-first"), request("settings-second")];

      for (const requestId of asking) {
        yield* trace.send({ requestId, type: "GET_SETTINGS_LINE" });
      }

      yield* Deferred.succeed(finishSettings, undefined);
      assert.deepEqual(yield* Queue.take(lines), {
        line: "routing settings",
        requestIds: asking,
        served: true,
      });
      assert.ok(actor.getSnapshot().hasTag("busy"));
      assert.equal(committedSeal(actor.getSnapshot()), openSeal);

      yield* Deferred.succeed(finishWrite, undefined);
      yield* waitUntilQuiet(actor);
      assert.equal(committedSeal(actor.getSnapshot()), changed);

      yield* trace.send({ type: "STORE_CHANGED" });
      assert.equal(yield* Queue.take(restored), openSeal.id);
      yield* waitUntilQuiet(actor);

      const reportId = request("report");
      yield* trace.send({
        call: ToolCall.make({
          actor: Actor.make({ agent: "directorate_liaison", session: parent }),
          callers: "owner",
          tool: "directorate_report",
        }),
        prose: ProseSchema.make({}),
        requestId: reportId,
        type: "REPORT",
      });
      assert.equal(yield* Queue.take(filings), reportId);
      yield* waitFor(actor, (s) => s.matches({ closing: "idle" }));
      assert.equal(committedSeal(actor.getSnapshot()), reported);

      const abandonId = request("abandon");
      yield* trace.send({
        abandonedBy: parent,
        requestId: abandonId,
        type: "ABANDON",
      });
      assert.equal(yield* Queue.take(filings), abandonId);
      yield* waitUntilQuiet(actor);
      yield* TestClock.adjust("1 minute");
      yield* waitFor(actor, (s) => s.matches("sealed"));
      trace.assertNoRejections();

      const capture = yield* begin({
        at,
        capture: captured,
        id: openSeal.id,
        seal: undefined,
        version: undefined,
      });

      const requestId = request("capture-settings");
      yield* capture.trace.send({ requestId, type: "GET_SETTINGS_LINE" });
      assert.deepEqual(yield* Queue.take(lines), {
        line: undefined,
        requestIds: [requestId],
        served: false,
      });
      yield* Deferred.succeed(finishCapture, undefined);
      yield* waitFor(capture.actor, (s) => s.matches("discarded"));
      capture.trace.assertNoRejections();
      witness.assertComplete();
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  );
});
