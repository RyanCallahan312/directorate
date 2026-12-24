import { test } from "bun:test";
import assert from "node:assert/strict";

import { createEffectActor, createEffectLogic, waitFor } from "@xstate/effect";
import { Deferred, Effect } from "effect";

import {
  LocatedSchema,
  observerMachine,
} from "../../src/review/observer/machine.ts";
import { runPromise } from "../logs.ts";
import { coverage, observe } from "../machine-routing.ts";

test("routing: observer locates again after a writer moves and ends when no work remains", async () => {
  await runPromise(
    Effect.gen(function* observerRouting() {
      const witness = coverage(observerMachine);
      const local = yield* Deferred.make<"moved">();
      const remote = yield* Deferred.make<"moved">();
      const ended = yield* Deferred.make<undefined>();

      const looks = [
        LocatedSchema.cases.Local.make({}),
        LocatedSchema.cases.Remote.make({}),
        LocatedSchema.cases.Done.make({}),
      ];

      const machine = observerMachine.provide({
        actions: { end: () => Deferred.succeed(ended, undefined) },
        actors: {
          local: createEffectLogic(Deferred.await(local)),
          locate: createEffectLogic(
            Effect.sync(() => {
              const place = looks.shift();
              assert.ok(place, "unexpected location lookup");

              return place;
            })
          ),
          remote: createEffectLogic(Deferred.await(remote)),
        },
      });

      const actor = yield* createEffectActor(machine);
      const trace = observe(actor, witness);
      yield* Effect.addFinalizer(() => Effect.sync(trace.close));

      yield* waitFor(actor, (s) => s.matches({ following: "local" }));
      yield* Deferred.succeed(local, "moved");
      yield* waitFor(actor, (s) => s.matches({ following: "remote" }));
      yield* Deferred.succeed(remote, "moved");
      yield* waitFor(actor, (s) => s.matches("ended"));
      yield* Deferred.await(ended);
      assert.deepEqual(looks, []);
      trace.assertNoRejections();
      witness.assertComplete();
    }).pipe(Effect.scoped)
  );
});
