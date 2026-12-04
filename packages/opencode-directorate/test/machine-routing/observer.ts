import { test } from "bun:test";
import assert from "node:assert/strict";

import { createEffectActor, createEffectLogic, waitFor } from "@xstate/effect";
import { Deferred, Effect } from "effect";
import { TestClock } from "effect/testing";

import { ActivationIdSchema } from "../../src/platform/activation-id.ts";
import { ClaimHolder } from "../../src/platform/claims.ts";
import {
  LocatedSchema,
  RemoteInputSchema,
} from "../../src/workflow/review/observer/definition.ts";
import { observerMachine } from "../../src/workflow/review/observer/machine/machine.ts";
import { runPromise } from "../logs.ts";
import { coverage, observe } from "../machine-routing.ts";

test("routing: observer follows a local writer, a remote holder, then adopts after grace", () =>
  runPromise(
    Effect.gen(function* observerRouting() {
      const witness = coverage(observerMachine);
      const local = yield* Deferred.make<"moved">();
      const remote = yield* Deferred.make<"moved">();
      const adopt = yield* Deferred.make<"over">();
      const localFollowed = yield* Deferred.make<undefined>();
      const remoteFollowed = yield* Deferred.make<undefined>();
      const adoptionStarted = yield* Deferred.make<undefined>();

      const holder = ClaimHolder.make({
        epoch: ActivationIdSchema.make("observer-routing"),
        holder: "elsewhere",
      });

      const located = [
        LocatedSchema.cases.Local.make({}),
        LocatedSchema.cases.Remote.make({ holder }),
        LocatedSchema.cases.Unheld.make({}),
      ];

      const looks = [...located];

      const machine = observerMachine.provide({
        actions: { end: () => Effect.void },
        actors: {
          adopt: createEffectLogic(
            Deferred.succeed(adoptionStarted, undefined).pipe(
              Effect.andThen(Deferred.await(adopt))
            )
          ),
          announced: createEffectLogic(Effect.never),
          local: createEffectLogic(
            Deferred.succeed(localFollowed, undefined).pipe(
              Effect.andThen(Deferred.await(local))
            )
          ),
          locate: createEffectLogic(
            Effect.suspend(() => {
              const place = looks.shift();
              assert.ok(place, "unexpected location lookup");

              return Effect.succeed(place);
            })
          ),
          remote: createEffectLogic({
            effect: ({ input }) => {
              assert.equal(
                input.holder,
                holder,
                "remote invoke must use the exact located holder"
              );

              return Deferred.succeed(remoteFollowed, undefined).pipe(
                Effect.andThen(Deferred.await(remote))
              );
            },
            schemas: { input: RemoteInputSchema },
          }),
        },
      });

      const actor = yield* createEffectActor(machine);
      const trace = observe(actor, witness);
      yield* Effect.addFinalizer(() => Effect.sync(trace.close));

      yield* Deferred.await(localFollowed);
      yield* Deferred.succeed(local, "moved");
      yield* Deferred.await(remoteFollowed);
      yield* Deferred.succeed(remote, "moved");
      yield* TestClock.adjust("999 millis");
      assert.equal(yield* Deferred.isDone(adoptionStarted), false);
      yield* TestClock.adjust("1 millis");
      yield* Deferred.await(adoptionStarted);
      yield* Deferred.succeed(adopt, "over");
      yield* waitFor(actor, (snapshot) => snapshot.status === "done");
      assert.deepEqual(looks, []);
      trace.assertNoRejections();
      witness.assertComplete();
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  ));
