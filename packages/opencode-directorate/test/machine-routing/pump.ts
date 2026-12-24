import { test } from "bun:test";
import assert from "node:assert/strict";

import { createEffectActor, createEffectLogic, waitFor } from "@xstate/effect";
import { Deferred, Effect, Queue } from "effect";

import { pumpMachine } from "../../src/platform/mailroom/pump/machine/machine.ts";
import type { AttemptSchema } from "../../src/platform/mailroom/pump/protocol.ts";
import {
  ClaimAttempt,
  IdSchema,
  IdleInputSchema,
  Freshness,
  OfferOutcome,
  SettledSchema,
} from "../../src/platform/mailroom/pump/protocol.ts";
import { RequestIdSchema } from "../../src/platform/mailroom/reply-channel.ts";
import { runPromise } from "../logs.ts";
import { coverage, observe, waitUntilQuiet } from "../machine-routing.ts";

test("routing: Pump claims once, retries a busy offer and settles queued commands on close", async () => {
  await runPromise(
    Effect.gen(function* pumpRouting() {
      const witness = coverage(pumpMachine);
      const start = yield* Deferred.make<undefined>();
      const refuse = yield* Deferred.make<undefined>();
      const fresh = yield* Deferred.make<undefined>();
      const ready = yield* Deferred.make<undefined>();
      const answered = yield* Deferred.make<undefined>();
      const idle = yield* Deferred.make<undefined>();
      const closing = yield* Deferred.make<undefined>();
      const through = yield* Queue.unbounded<string>();

      const started = (stage: string, gate: Deferred.Deferred<undefined>) =>
        Queue.offer(through, stage).pipe(Effect.andThen(Deferred.await(gate)));

      const ask = RequestIdSchema.make("first-command");
      const cancelled = RequestIdSchema.make("cancelled-command");
      const refused = RequestIdSchema.make("refused-command");
      const requeue = RequestIdSchema.make("next-activation");
      const watched = RequestIdSchema.make("observer");
      const result = new Map<string, string>();
      let attempts = 0;
      let offers = 0;

      const machine = pumpMachine.provide({
        actions: {
          cancel: () =>
            Effect.sync(() => {
              throw new Error("queued cancellation reached writer");
            }),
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
            schemas: { input: IdSchema },
          }),
          attempt: createEffectLogic(
            Effect.suspend((): Effect.Effect<typeof AttemptSchema.Type> => {
              attempts += 1;

              if (attempts === 1) {
                return Deferred.await(start).pipe(
                  Effect.as(ClaimAttempt.Granted)
                );
              }

              assert.equal(attempts, 2, "a refused claim must not retry");

              return Deferred.await(refuse).pipe(
                Effect.as(ClaimAttempt.AlreadyHeld)
              );
            })
          ),
          fresh: createEffectLogic({
            effect: ({ input }) => {
              assert.equal(input.id, ask);

              return started("fresh", fresh).pipe(
                Effect.as({ id: input.id, outcome: Freshness.Current })
              );
            },
            schemas: { input: IdSchema },
          }),
          hydrate: createEffectLogic(Effect.succeed(true)),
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
            schemas: { input: IdSchema },
          }),
          stop: createEffectLogic(started("stop", closing)),
        },
      });

      const actor = yield* createEffectActor(machine);
      const trace = observe(actor, witness);
      yield* Effect.addFinalizer(() => Effect.sync(trace.close));

      // Mailroom admits only a caller's envelope and that same caller's cancellation.
      yield* trace.send({ id: watched, kind: "watch", type: "ENVELOPE" });
      yield* trace.send({ id: ask, kind: "ask", type: "ENVELOPE" });
      yield* trace.send({ id: cancelled, kind: "ask", type: "ENVELOPE" });
      yield* trace.send({ id: cancelled, type: "CANCEL" });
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

      yield* trace.send({ type: "CLOSE" });
      assert.equal(yield* Queue.take(through), "stop");
      yield* trace.send({ id: requeue, kind: "tell", type: "ENVELOPE" });
      yield* trace.send({ type: "END" });
      assert.equal(actor.getSnapshot().status, "active");
      yield* Deferred.completeWith(closing, Effect.undefined);
      yield* waitFor(actor, (s) => s.status === "done");
      assert.equal(attempts, 1);
      assert.equal(offers, 2);
      assert.deepEqual(
        result,
        new Map([
          [ask, "answered"],
          [cancelled, "cancelled"],
          [requeue, "requeue"],
          [watched, "delivered"],
        ]),
        "Pump must settle each correlated envelope with its own FIFO outcome"
      );
      trace.assertNoRejections();

      const contender = yield* createEffectActor(machine);
      const refusedTrace = observe(contender, witness);
      yield* Effect.addFinalizer(() => Effect.sync(refusedTrace.close));
      yield* refusedTrace.send({ id: refused, kind: "ask", type: "ENVELOPE" });
      yield* Deferred.succeed(refuse, undefined);
      yield* waitFor(contender, (s) => s.status === "done");
      assert.equal(attempts, 2);
      assert.equal(result.get(refused), "failed");
      refusedTrace.assertNoRejections();
      witness.assertComplete();
    }).pipe(Effect.scoped)
  );
});
