import { afterEach, test } from "bun:test";
// The foundation the Dispatch and Ship machines stand on: an `@xstate/effect` machine hosted by an Effect scope, and
// Effect's `Arbitrary` as the property engine.
import assert from "node:assert/strict";

import {
  createEffectActor,
  createEffectLogic,
  sendAndAwait,
  setupEffect,
  waitFor,
} from "@xstate/effect";
import {
  Arbitrary,
  Context,
  Deferred,
  Effect,
  Exit,
  Predicate,
  Ref,
  Schema,
  Scope,
} from "effect";

import { runPromise, runPromiseExit, verifyLogs } from "../logs.ts";
import { check } from "../property.ts";

afterEach(verifyLogs);

class Carrier extends Context.Service<
  Carrier,
  { readonly deliver: (parcel: string) => Effect.Effect<string> }
>()("test/Carrier") {}

const deliver = createEffectLogic({
  effect: ({ input }) =>
    Carrier.use((carrier) => carrier.deliver(input.parcel)),
  schemas: { input: Schema.Struct({ parcel: Schema.String }) },
});

const machine = setupEffect({
  actors: { deliver },
  schemas: {
    context: Schema.Struct({ parcel: Schema.String, receipt: Schema.String }),
    events: {
      SEND: Schema.Struct({}),
    },
    input: Schema.Struct({ parcel: Schema.String }),
  },
}).createMachine({
  context: ({ input }) => ({ parcel: input.parcel, receipt: "" }),
  initial: "idle",
  states: {
    delivered: { type: "final" },
    delivering: {
      invoke: {
        input: ({ context }) => ({ parcel: context.parcel }),
        onDone: ({ context, event }) => ({
          context: { ...context, receipt: event.output },
          target: "delivered",
        }),
        src: "deliver",
      },
    },
    idle: { on: { SEND: { target: "delivering" } } },
  },
});

test("a hosted machine processes an event through its service, and closing the scope interrupts the invocation", async () => {
  await runPromise(
    Effect.gen(function* hosted() {
      const started = yield* Deferred.make<string>();
      const finalized = yield* Ref.make(false);

      // The first delivery answers; the second never does, so only the closing scope can end it.
      const answering = Carrier.of({
        deliver: (parcel) => Effect.succeed(`receipt:${parcel}`),
      });

      const hanging = Carrier.of({
        deliver: (parcel) =>
          Deferred.succeed(started, parcel).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Ref.set(finalized, true))
          ),
      });

      const receipt = yield* Effect.gen(function* answered() {
        const actor = yield* createEffectActor(machine, {
          input: { parcel: "p1" },
        });

        const accepted = yield* sendAndAwait(actor, { type: "SEND" });

        assert.equal(accepted.value, "delivering");

        const done = yield* waitFor(actor, (s) => s.matches("delivered"));

        return done.context.receipt;
      }).pipe(Effect.scoped, Effect.provideService(Carrier, answering));

      assert.equal(receipt, "receipt:p1");

      const scope = yield* Scope.make();

      const actor = yield* createEffectActor(machine, {
        input: { parcel: "p2" },
      }).pipe(Scope.provide(scope), Effect.provideService(Carrier, hanging));

      yield* sendAndAwait(actor, { type: "SEND" });

      assert.equal(yield* Deferred.await(started), "p2");
      assert.equal(yield* Ref.get(finalized), false);

      yield* Scope.close(scope, Exit.void);

      assert.equal(yield* Ref.get(finalized), true);
    })
  );
});

const numbers = Arbitrary.array(
  Arbitrary.schema(
    Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 0 }))
  ),
  { maxLength: 20 }
);

const noLargeNumber = (values: readonly number[]) =>
  Effect.succeed(values.every((value) => value < 500));

test("a falsified property shrinks to its smallest failure, replays it, and fails the test", async () => {
  await runPromise(
    Effect.gen(function* falsified() {
      const first = yield* Arbitrary.checkEffect(numbers, noLargeNumber, {
        runs: 200,
        seed: 7,
      });

      assert.ok(Predicate.isTagged(first, "Falsified"));
      assert.deepEqual(first.shrunkInput, [500]);

      const replayed = yield* Arbitrary.checkEffect(numbers, noLargeNumber, {
        replay: first.replay,
      });

      assert.ok(Predicate.isTagged(replayed, "Falsified"));
      assert.deepEqual(replayed.shrunkInput, first.shrunkInput);
      assert.equal(replayed.replay, first.replay);

      const exit = yield* Effect.promise(
        async () =>
          await runPromiseExit(
            check(numbers, noLargeNumber, { runs: 200, seed: 7 })
          )
      );

      assert.ok(Exit.isFailure(exit));
      assert.match(String(exit.cause), /minimized: \[ 500 \][\s\S]*replay: /u);

      const passed = yield* check(numbers, (values) => values.length <= 20, {
        seed: 7,
      });

      assert.equal(passed._tag, "Passed");
    })
  );
});
