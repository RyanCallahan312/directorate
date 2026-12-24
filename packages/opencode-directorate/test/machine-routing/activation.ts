import { test } from "bun:test";
import assert from "node:assert/strict";

import { createEffectActor, createEffectLogic, waitFor } from "@xstate/effect";
import { Deferred, Effect } from "effect";

import { activationMachine } from "../../src/platform/mailroom/activation/machine/machine.ts";
import {
  isActivationOpen,
  isActivationOpenOrFenced,
  isActivationQuiet,
  isStandDownComplete,
} from "../../src/platform/mailroom/activation/machine/selectors.ts";
import { runPromise } from "../logs.ts";
import { coverage, observe } from "../machine-routing.ts";

test("routing: activation remembers a resume during drain and fences permanently", async () => {
  await runPromise(
    Effect.gen(function* activationRouting() {
      const witness = coverage(activationMachine);
      const first = yield* Deferred.make<undefined>();
      const second = yield* Deferred.make<undefined>();
      const last = yield* Deferred.make<undefined>();
      const drains = [first, second, last];

      const machine = activationMachine.provide({
        actors: {
          drain: createEffectLogic(
            Effect.suspend(() => {
              const gate = drains.shift();
              assert.ok(gate, "unexpected drain");

              return Deferred.await(gate);
            })
          ),
        },
      });

      const actor = yield* createEffectActor(machine);
      const trace = observe(actor, witness);
      yield* Effect.addFinalizer(() => Effect.sync(trace.close));

      // Mailroom suspend/resume and the permanent fence are independent of drain completion.
      yield* trace.send({ type: "SUSPEND" });
      assert.equal(isActivationQuiet(actor.getSnapshot()), false);
      yield* trace.send({ type: "RESUME" });
      assert.equal(isActivationOpen(actor.getSnapshot()), false);
      yield* Deferred.completeWith(first, Effect.undefined);
      yield* waitFor(actor, isActivationOpen);

      yield* trace.send({ type: "SUSPEND" });
      yield* Deferred.completeWith(second, Effect.undefined);
      yield* waitFor(actor, isStandDownComplete);
      assert.equal(isActivationOpen(actor.getSnapshot()), false);
      yield* trace.send({ type: "FENCE" });
      assert.ok(isActivationOpenOrFenced(actor.getSnapshot()));
      yield* trace.send({ type: "RESUME" });
      assert.equal(
        isActivationOpen(actor.getSnapshot()),
        false,
        "a fenced activation must ignore resume"
      );
      yield* Deferred.completeWith(last, Effect.undefined);
      yield* waitFor(actor, (snapshot) => snapshot.status === "done");
      trace.assertNoRejections();
      witness.assertComplete();
    }).pipe(Effect.scoped)
  );
});
