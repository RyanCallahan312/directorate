import assert from "node:assert/strict";
import { test } from "node:test";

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
          adopt: createEffectLogic(Deferred.await(adopt)),
          announced: createEffectLogic(Effect.never),
          local: createEffectLogic(Deferred.await(local)),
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

              return Deferred.await(remote);
            },
            schemas: { input: RemoteInputSchema },
          }),
        },
      });

      const actor = yield* createEffectActor(machine);
      assert.deepEqual(actor.getSnapshot().context, {});
      const trace = observe(actor, witness);
      yield* Effect.addFinalizer(() => Effect.sync(trace.close));

      const following = yield* waitFor(actor, (snapshot) =>
        snapshot.matches("following.local")
      );

      assert.deepEqual(following.getInputs(), {});
      yield* Deferred.succeed(local, "moved");

      const holding = yield* waitFor(actor, (snapshot) =>
        snapshot.matches("following.remote")
      );

      assert.deepEqual(holding.context, {});
      assert.deepEqual(holding.getInputs(), {
        "observer.following.remote": { holder },
      });
      yield* Deferred.succeed(remote, "moved");

      const unheld = yield* waitFor(actor, (snapshot) =>
        snapshot.matches("unheld")
      );

      assert.deepEqual(unheld.context, {});
      assert.deepEqual(unheld.getInputs(), {});
      yield* TestClock.adjust("1 minute");
      yield* waitFor(actor, (snapshot) => snapshot.matches("adopting"));
      yield* Deferred.succeed(adopt, "over");
      yield* waitFor(actor, (snapshot) => snapshot.matches("ended"));
      assert.deepEqual(looks, []);
      trace.assertNoRejections();
      witness.assertComplete();
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  ));
