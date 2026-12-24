import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";

import {
  createEffectActor,
  createEffectLogic,
  sendAndAwait,
  waitFor,
} from "@xstate/effect";
import { Deferred, Effect } from "effect";
import { TestClock } from "effect/testing";

import {
  holdingMachine,
  placementEvidence,
} from "../../src/records/lease/machine.ts";
import {
  BeatOutputSchema,
  LeaseInputSchema,
  LeaseUnplaced,
  Placed,
  PlaceOutputSchema,
  VacateOutputSchema,
} from "../../src/records/lease/protocol.ts";
import { LeaseTokenSchema } from "../../src/records/lease/token.ts";
import { runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

const leaseInput = {
  root: "/state/test-lease",
  token: LeaseTokenSchema.make("holding-token"),
};

const unusedBeat = createEffectLogic({
  effect: () =>
    Effect.sync(() => {
      throw new Error("this placement must not arm a heartbeat");
    }),
  schemas: { input: LeaseInputSchema, output: BeatOutputSchema },
});

test("release during a running heartbeat interrupts the beat and vacates the same holding once", async () => {
  await runPromise(
    Effect.gen(function* releaseDuringBeat() {
      const entered = yield* Deferred.make<true>();
      const stopped = yield* Deferred.make<true>();
      const vacates: (typeof leaseInput)[] = [];

      const machine = holdingMachine.provide({
        actions: {
          lose: () =>
            Effect.sync(() => {
              throw new Error("ordinary release is not loss");
            }),
        },
        actors: {
          beat: createEffectLogic({
            effect: () =>
              Deferred.succeed(entered, true).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() => Deferred.succeed(stopped, true))
              ),
            schemas: { input: LeaseInputSchema, output: BeatOutputSchema },
          }),
          place: createEffectLogic({
            effect: () => Effect.succeed(Placed.make({})),
            schemas: { input: LeaseInputSchema, output: PlaceOutputSchema },
          }),
          vacate: createEffectLogic({
            effect: ({ input }) =>
              Effect.sync(() => vacates.push(input)).pipe(Effect.asVoid),
            schemas: { input: LeaseInputSchema, output: VacateOutputSchema },
          }),
        },
      });

      const actor = yield* createEffectActor(machine, { input: leaseInput });
      yield* waitFor(actor, (snapshot) => snapshot.matches("holding"));
      yield* TestClock.adjust("15 seconds");
      yield* Deferred.await(entered);
      assert.ok(actor.getSnapshot().matches("beating"));

      const released = yield* sendAndAwait(actor, { type: "RELEASE" });
      assert.ok(
        !released.matches("beating"),
        "release must leave the blocked beat"
      );
      yield* waitFor(actor, (snapshot) => snapshot.matches("released"));
      yield* Deferred.await(stopped);
      assert.deepEqual(vacates, [leaseInput]);
    }).pipe(
      Effect.scoped,
      Effect.provide(TestClock.layer()),
      Effect.timeout("5 seconds")
    )
  );
});

test("a release queued during placement does not preempt it and vacates once", async () => {
  await runPromise(
    Effect.gen(function* queuedRelease() {
      const started = yield* Deferred.make<true>();
      const placed = yield* Deferred.make<Placed>();
      const vacating = yield* Deferred.make<true>();
      const vacated = yield* Deferred.make<true>();
      const tokens: string[] = [];

      const machine = holdingMachine.provide({
        actions: {
          lose: () =>
            Effect.sync(() => {
              throw new Error("ordinary release is not loss");
            }),
        },
        actors: {
          beat: unusedBeat,
          place: createEffectLogic({
            effect: ({ input }) =>
              Effect.sync(() => tokens.push(input.token)).pipe(
                Effect.andThen(Deferred.succeed(started, true)),
                Effect.andThen(Deferred.await(placed))
              ),
            schemas: { input: LeaseInputSchema, output: PlaceOutputSchema },
          }),
          vacate: createEffectLogic({
            effect: ({ input }) =>
              Effect.sync(() => tokens.push(input.token)).pipe(
                Effect.andThen(Deferred.succeed(vacating, true)),
                Effect.andThen(Deferred.await(vacated)),
                Effect.asVoid
              ),
            schemas: { input: LeaseInputSchema, output: VacateOutputSchema },
          }),
        },
      });

      const actor = yield* createEffectActor(machine, { input: leaseInput });
      yield* Deferred.await(started);
      yield* sendAndAwait(actor, { type: "RELEASE" });
      assert.ok(
        actor.getSnapshot().matches({ placing: "releasing" }),
        "release must not leave the active placement"
      );

      yield* Deferred.succeed(placed, Placed.make({}));
      yield* Deferred.await(vacating);
      assert.ok(actor.getSnapshot().matches("releasing"));
      yield* sendAndAwait(actor, { type: "RELEASE" });
      assert.ok(actor.getSnapshot().matches("releasing"));

      yield* Deferred.succeed(vacated, true);
      yield* waitFor(actor, (snapshot) => snapshot.matches("released"));
      assert.deepEqual(tokens, [leaseInput.token, leaseInput.token]);
    }).pipe(Effect.scoped, Effect.timeout("2 seconds"))
  );
});

test("placement failure and placement invoke error end failed with distinct evidence", async () => {
  await runPromise(
    Effect.gen(function* failedPlacement() {
      for (const failure of [
        {
          effect: Effect.succeed(
            LeaseUnplaced.make({ message: "root unwritable" })
          ),
          expected: "root unwritable",
        },
        {
          effect: Effect.sync(() => {
            throw new Error("unexpected place fault");
          }),
          expected: "placing the lease died",
        },
      ]) {
        const machine = holdingMachine.provide({
          actions: {
            lose: () =>
              Effect.sync(() => {
                throw new Error("failed placement never held the lease");
              }),
          },
          actors: {
            beat: unusedBeat,
            place: createEffectLogic({
              effect: () => failure.effect,
              schemas: { input: LeaseInputSchema, output: PlaceOutputSchema },
            }),
            vacate: createEffectLogic({
              effect: () =>
                Effect.sync(() => {
                  throw new Error("failed placement has nothing to vacate");
                }),
              schemas: { input: LeaseInputSchema, output: VacateOutputSchema },
            }),
          },
        });

        const actor = yield* createEffectActor(machine, { input: leaseInput });

        const final = yield* waitFor(actor, (snapshot) =>
          snapshot.matches("failed")
        );

        assert.deepEqual(
          placementEvidence(final),
          LeaseUnplaced.make({ message: failure.expected })
        );
      }
    }).pipe(Effect.scoped, Effect.timeout("2 seconds"))
  );
});
