import { test } from "bun:test";
import assert from "node:assert/strict";

import { createEffectActor, setupEffect, waitFor } from "@xstate/effect";
import { Effect, Schema } from "effect";
import { standardSchemaValidator } from "xstate/validation";

import { runPromise } from "../logs.ts";
import { checkInput, coverage, observe } from "../machine-routing.ts";

const setup = setupEffect({
  schemas: {
    context: Schema.Struct({ count: Schema.Finite }),
    events: { FINISH: Schema.Struct({}), STEP: Schema.Struct({}) },
    input: Schema.Struct({ count: Schema.Finite }),
    internalEvents: { INTERNAL: Schema.Struct({}) },
  },
  states: {
    pass: { schemas: { input: Schema.Struct({ token: Schema.String }) } },
  },
  validator: standardSchemaValidator(),
});

const machine = setup.createMachine({
  context: ({ input }) => input,
  id: "routing-driver",
  initial: { input: { token: "route" }, target: "pass" },
  states: {
    done: { type: "final" },
    pass: { always: { target: "waiting" } },
    waiting: {
      on: {
        FINISH: { target: "done" },
        STEP: { target: "working" },
      },
    },
    working: { on: { FINISH: { target: "done" } } },
  },
});

test("routing: driver validates starts and observes a complete admitted trace without rejection", async () => {
  await runPromise(
    Effect.gen(function* driverRouting() {
      const input = { count: 1 };
      checkInput(machine, input);
      const witness = coverage(machine);
      const actor = yield* createEffectActor(machine, { input });
      const trace = observe(actor, witness);
      yield* Effect.addFinalizer(() => Effect.sync(trace.close));
      assert.equal(actor.getSnapshot().status, "active");
      yield* trace.send({ type: "STEP" });
      yield* trace.send({ type: "FINISH" });
      yield* waitFor(actor, (snapshot) => snapshot.status === "done");
      trace.assertNoRejections();
      witness.assertComplete();
    }).pipe(Effect.scoped)
  );
});
