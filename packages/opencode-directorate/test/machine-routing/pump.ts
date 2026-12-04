import { test } from "bun:test";
import assert from "node:assert/strict";

import { createEffectActor, createEffectLogic, waitFor } from "@xstate/effect";
import { Arbitrary, Deferred, Effect, Queue, Schema } from "effect";
import { TestClock } from "effect/testing";
import { types } from "xstate";

import { pumpMachine } from "../../src/platform/pump/machine/machine.ts";
import {
  ClaimAttempt,
  IdleInputSchema,
  Freshness,
  OfferOutcome,
  SettledSchema,
} from "../../src/platform/pump/protocol.ts";
import type { AttemptSchema } from "../../src/platform/pump/protocol.ts";
import { RequestIdSchema } from "../../src/platform/reply-channel.ts";
import { pumpAsk } from "../arbitraries.ts";
import { runPromise } from "../logs.ts";
import {
  checkInput,
  coverage,
  observe,
  waitUntilQuiet,
} from "../machine-routing.ts";

test("routing: Pump retries a busy writer, correlates settlement, and respects the handover FIFO", () =>
  runPromise(
    Effect.gen(function* pumpRouting() {
      const witness = coverage(pumpMachine);
      const start = yield* Deferred.make<undefined>();
      const fresh = yield* Deferred.make<undefined>();
      const ready = yield* Deferred.make<undefined>();
      const answered = yield* Deferred.make<undefined>();
      const idle = yield* Deferred.make<undefined>();
      const flush = yield* Deferred.make<undefined>();
      const closing = yield* Deferred.make<undefined>();
      const through = yield* Queue.unbounded<string>();

      const started = (stage: string, gate: Deferred.Deferred<undefined>) =>
        Queue.offer(through, stage).pipe(Effect.andThen(Deferred.await(gate)));

      const producer = pumpAsk.pipe(
        Arbitrary.filter(({ envelope }) => envelope.id.length > 0)
      );

      const [queued] = yield* Arbitrary.sampleEffect(producer, {
        count: 1,
        seed: "routing:pump",
        size: 4,
      });

      assert.ok(queued);
      const ask = RequestIdSchema.make("first-command");
      const requeue = RequestIdSchema.make("next-activation");
      const watched = RequestIdSchema.make("observer");
      const result = new Map<string, string>();
      const holder = types<{ holder: string }>();
      const request = Schema.Struct({ id: RequestIdSchema });
      let attempts = 0;
      let offers = 0;

      const machine = pumpMachine.provide({
        actions: {
          cancel: () =>
            Effect.die(new Error("queued cancellation reached writer")),
          settle: ({ ids, outcome }) =>
            Effect.sync(() => {
              for (const id of ids) {
                assert.equal(result.has(id), false);
                result.set(
                  id,
                  SettledSchema.match(outcome, {
                    Answered: () => "answered",
                    Cancelled: () => "cancelled",
                    Delivered: () => "delivered",
                    Failed: () => "failed",
                    NotAdmitted: () => "notAdmitted",
                    Rehydrate: () => "rehydrate",
                    Requeue: () => "requeue",
                    WriterStopped: () => "writerStopped",
                  })
                );
              }
            }),
        },
        actors: {
          answer: createEffectLogic({
            effect: ({ input }) => {
              assert.equal(input.id, ask);

              return started("answer", answered).pipe(
                Effect.as({ answered: true, id: input.id })
              );
            },
            schemas: { input: request },
          }),
          attempt: createEffectLogic({
            effect: Effect.suspend(
              (): Effect.Effect<typeof AttemptSchema.Type> => {
                attempts += 1;

                return attempts === 1
                  ? Deferred.await(start).pipe(
                      Effect.as(ClaimAttempt.AlreadyHeld)
                    )
                  : Effect.succeed(ClaimAttempt.ClaimTaken);
              }
            ),
            schemas: { input: holder },
          }),
          flush: createEffectLogic({
            effect: ({ input }) =>
              started(
                input.flush ? "flush" : "close",
                input.flush ? flush : closing
              ),
            schemas: { input: types<{ flush: boolean }>() },
          }),
          fresh: createEffectLogic({
            effect: ({ input }) => {
              assert.equal(input.id, ask);

              return started("fresh", fresh).pipe(
                Effect.as({ id: input.id, outcome: Freshness.Current })
              );
            },
            schemas: { input: request },
          }),
          hydrate: createEffectLogic({
            effect: Effect.succeed(true),
            schemas: { input: holder },
          }),
          idle: createEffectLogic({
            effect: ({ input }) => {
              assert.equal(input.id, ask);

              return started(
                input.capped ? "settle" : "retry",
                input.capped ? idle : ready
              ).pipe(Effect.as({ id: input.id }));
            },
            schemas: { input: IdleInputSchema },
          }),
          offer: createEffectLogic({
            effect: ({ input }) => {
              assert.equal(input.id, ask);
              offers += 1;

              return Effect.succeed({
                id: input.id,
                outcome:
                  offers === 1
                    ? OfferOutcome.WriterBusy
                    : OfferOutcome.Admitted,
              });
            },
            schemas: { input: request },
          }),
          stop: createEffectLogic({
            effect: Effect.void,
            schemas: { input: holder },
          }),
          wait: createEffectLogic({
            effect: Effect.void,
            schemas: { input: holder },
          }),
        },
      });

      const { input } = queued;
      checkInput(pumpMachine, input);
      const actor = yield* createEffectActor(machine, { input });
      const trace = observe(actor, witness);
      yield* Effect.addFinalizer(() => Effect.sync(trace.close));

      // Mailroom admits only a caller's envelope and that same caller's cancellation.
      yield* trace.send({ id: watched, kind: "watch", type: "ENVELOPE" });
      yield* trace.send({ id: ask, kind: "ask", type: "ENVELOPE" });
      yield* trace.send(queued.envelope);
      yield* trace.send(queued.cancel);
      yield* Deferred.completeWith(start, Effect.undefined);
      assert.equal(yield* Queue.take(through), "fresh");
      yield* Deferred.completeWith(fresh, Effect.undefined);
      assert.equal(yield* Queue.take(through), "retry");
      yield* Deferred.completeWith(ready, Effect.undefined);
      assert.equal(yield* Queue.take(through), "answer");
      yield* Deferred.completeWith(answered, Effect.undefined);
      assert.equal(yield* Queue.take(through), "settle");
      yield* Deferred.completeWith(idle, Effect.undefined);
      yield* waitUntilQuiet(actor);

      yield* trace.send({ type: "STEP_DOWN" });
      assert.equal(yield* Queue.take(through), "flush");
      yield* trace.send({ id: requeue, kind: "tell", type: "ENVELOPE" });
      yield* Deferred.completeWith(flush, Effect.undefined);
      yield* waitFor(actor, (s) => s.status === "done");
      assert.equal(attempts, 2);
      assert.equal(offers, 2);
      assert.deepEqual(
        result,
        new Map([
          [ask, "answered"],
          [queued.cancel.id, "cancelled"],
          [requeue, "requeue"],
          [watched, "delivered"],
        ]),
        "Pump must settle each correlated envelope with its own FIFO outcome"
      );
      trace.assertNoRejections();

      const fenced = yield* createEffectActor(machine, {
        input: { ...input, holder: "fenced-writer" },
      });

      const closingTrace = observe(fenced, witness);
      yield* Effect.addFinalizer(() => Effect.sync(closingTrace.close));
      yield* waitUntilQuiet(fenced);
      yield* closingTrace.send({ flush: false, type: "CLOSE" });
      assert.equal(yield* Queue.take(through), "close");
      yield* closingTrace.send({ type: "END" });
      assert.equal(
        fenced.getSnapshot().status,
        "active",
        "close must wait for the pending drain"
      );
      yield* Deferred.completeWith(closing, Effect.undefined);
      yield* waitFor(fenced, (s) => s.status === "done");
      closingTrace.assertNoRejections();
      witness.assertComplete();
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  ));
