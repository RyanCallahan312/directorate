import assert from "node:assert/strict";
import { test } from "node:test";

import { createEffectActor, createEffectLogic, waitFor } from "@xstate/effect";
import { Deferred, Effect } from "effect";

import { activationMachine } from "../../src/platform/activation/machine/machine.ts";
import { runPromise } from "../logs.ts";
import { coverage, observe } from "../machine-routing.ts";

test("routing: activation remembers a resume during drain and fences permanently", () =>
  runPromise(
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
      assert.ok(
        (yield* trace.send({ type: "SUSPEND" })).matches(
          "standingDown.remainSuspended"
        )
      );
      assert.equal(
        (yield* trace.send({ type: "RESUME" })).matches("standingDown.reopen"),
        true,
        "activation must remember a resume requested during drain"
      );
      yield* Deferred.completeWith(first, Effect.undefined);
      yield* waitFor(actor, (snapshot) => snapshot.matches("open"));

      yield* trace.send({ type: "SUSPEND" });
      yield* Deferred.completeWith(second, Effect.undefined);
      yield* waitFor(actor, (snapshot) => snapshot.matches("suspended"));
      assert.ok((yield* trace.send({ type: "FENCE" })).matches("fenced"));
      assert.ok(
        (yield* trace.send({ type: "RESUME" })).matches("fenced"),
        "a fenced activation must ignore resume"
      );
      yield* Deferred.completeWith(last, Effect.undefined);
      yield* waitFor(actor, (snapshot) => snapshot.matches("drained"));
      trace.assertNoRejections();
      witness.assertComplete();
    }).pipe(Effect.scoped)
  ));
