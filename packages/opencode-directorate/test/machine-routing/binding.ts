import assert from "node:assert/strict";
import { test } from "node:test";

import { createEffectActor, createEffectLogic, waitFor } from "@xstate/effect";
import { Arbitrary, Deferred, Effect } from "effect";
import { TestClock } from "effect/testing";
import { types } from "xstate";

import { bindingMachine } from "../../src/workflow/review/binding.ts";
import { bindingStart } from "../arbitraries.ts";
import { bareSeal } from "../fixtures.ts";
import { runPromise } from "../logs.ts";
import { checkInput, coverage, observe } from "../machine-routing.ts";

test("routing: Binding admits START only when idle, correlates cancel, and clears before yielding", () =>
  runPromise(
    Effect.gen(function* bindingRouting() {
      const witness = coverage(bindingMachine);
      const validate = yield* Deferred.make<undefined>();
      const clearing = yield* Deferred.make<undefined>();
      const reply = yield* Deferred.make<string | undefined>();
      const tripped = yield* Deferred.make<string>();
      const released = yield* Deferred.make<string>();

      const producer = bindingStart.pipe(
        Arbitrary.filter(({ event }) => event.requestId.length > 0)
      );

      const [start] = yield* Arbitrary.sampleEffect(producer, {
        count: 1,
        seed: "routing:binding",
        size: 4,
      });

      assert.ok(start);
      const { input: spawnInput, event } = start;
      const { session } = spawnInput;
      const { requestId } = event;
      const seal = bareSeal({ ownerSession: session });
      const plan = { proposed: seal.id };
      const opened = { seal, takeover: false, text: "opened" };
      const seam = types<unknown>();

      const acquire = (conflict: boolean) =>
        createEffectActor(
          bindingMachine.provide({
            actions: {
              release: ({ requestId: id }) =>
                Deferred.succeed(released, id).pipe(Effect.asVoid),
              trip: ({ requestId: id }) =>
                Deferred.succeed(tripped, id).pipe(Effect.asVoid),
            },
            actors: {
              clear: createEffectLogic({
                effect: ({ input }) => {
                  assert.deepEqual(input.clears, [seal.id]);
                  assert.equal(input.session, session);

                  return Deferred.await(clearing).pipe(Effect.as(1));
                },
                schemas: {
                  input: types<{
                    clears: readonly string[];
                    session: string;
                  }>(),
                },
              }),
              finish: createEffectLogic({
                effect: ({ input }) =>
                  Deferred.succeed(reply, input.requestId).pipe(Effect.asVoid),
                schemas: { input: types<{ requestId: string | undefined }>() },
              }),
              link: createEffectLogic({
                effect: Effect.void,
                schemas: { input: seam },
              }),
              mark: createEffectLogic({
                effect: Effect.succeed(true),
                schemas: { input: seam },
              }),
              open: createEffectLogic({
                effect: Effect.succeed(opened),
                schemas: { input: seam },
              }),
              recover: createEffectLogic({
                effect: Effect.succeed({
                  conflict,
                  opened: undefined,
                  plan: {},
                  stale: undefined,
                }),
                schemas: { input: seam },
              }),
              reserve: createEffectLogic({
                effect: Effect.succeed(plan),
                schemas: { input: seam },
              }),
              retire: createEffectLogic({
                effect: Effect.void,
                schemas: { input: seam },
              }),
              validate: createEffectLogic({
                effect: ({ input }) => {
                  assert.equal(input.requestId, requestId);

                  return Deferred.await(validate).pipe(Effect.as(plan));
                },
                schemas: { input: types<{ requestId: string | undefined }>() },
              }),
            },
          }),
          { input: spawnInput }
        );

      checkInput(bindingMachine, spawnInput);
      const first = yield* acquire(true);
      const conflict = observe(first, witness);
      yield* Effect.addFinalizer(() => Effect.sync(conflict.close));
      yield* waitFor(first, (s) => s.matches("conflict"));
      yield* TestClock.adjust("30 seconds");
      yield* waitFor(first, (s) => s.matches("released"));
      conflict.assertNoRejections();

      const actor = yield* acquire(false);
      const trace = observe(actor, witness);
      yield* Effect.addFinalizer(() => Effect.sync(trace.close));
      yield* waitFor(actor, (s) => s.matches("idle"));

      const accepted = yield* trace.send(event);

      assert.ok(accepted.matches("changing.validate"));
      assert.equal(accepted.context.accepted, requestId);
      assert.ok(
        (yield* trace.send({ requestId, type: "cancel" })).matches(
          "changing.validate"
        )
      );
      assert.equal(yield* Deferred.await(tripped), requestId);
      yield* trace.send({ sealId: seal.id, type: "CLEAR_MARKER_IF" });
      yield* Deferred.completeWith(validate, Effect.undefined);
      yield* waitFor(actor, (s) => s.matches("clearing"));
      assert.equal(yield* Deferred.await(reply), requestId);
      assert.equal(yield* Deferred.await(released), requestId);
      assert.ok((yield* trace.send({ type: "YIELD" })).matches("clearing"));
      yield* Deferred.completeWith(clearing, Effect.undefined);
      yield* waitFor(actor, (s) => s.matches("released"));
      trace.assertNoRejections();
      witness.assertComplete();
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  ));
