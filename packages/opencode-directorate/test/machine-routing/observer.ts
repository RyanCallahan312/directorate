import assert from "node:assert/strict";
import { test } from "node:test";

import { createEffectActor, createEffectLogic, waitFor } from "@xstate/effect";
import { Deferred, Effect } from "effect";
import { TestClock } from "effect/testing";
import { types } from "xstate";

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

      const located = [
        { holder: "here", where: "local" },
        { holder: "elsewhere", where: "remote" },
        { holder: undefined, where: "unheld" },
      ] as const;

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
                "elsewhere",
                "remote invoke must use the located holder token"
              );

              return Deferred.await(remote);
            },
            schemas: { input: types<{ holder: string | undefined }>() },
          }),
        },
      });

      const actor = yield* createEffectActor(machine);
      const trace = observe(actor, witness);
      yield* Effect.addFinalizer(() => Effect.sync(trace.close));

      yield* waitFor(actor, (snapshot) => snapshot.matches("following.local"));
      yield* Deferred.succeed(local, "moved");

      const following = yield* waitFor(actor, (snapshot) =>
        snapshot.matches("following.remote")
      );

      assert.equal(
        following.context.holder,
        "elsewhere",
        "observer must follow the resolved remote holder"
      );
      yield* Deferred.succeed(remote, "moved");
      yield* waitFor(actor, (snapshot) => snapshot.matches("unheld"));
      yield* TestClock.adjust("1 minute");
      yield* waitFor(actor, (snapshot) => snapshot.matches("adopting"));
      yield* Deferred.succeed(adopt, "over");
      yield* waitFor(actor, (snapshot) => snapshot.matches("ended"));
      assert.deepEqual(looks, []);
      trace.assertNoRejections();
      witness.assertComplete();
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  ));
