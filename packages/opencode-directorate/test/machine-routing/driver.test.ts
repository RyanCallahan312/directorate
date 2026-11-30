import assert from "node:assert/strict";
import { test } from "node:test";

import { createEffectActor, setupEffect, waitFor } from "@xstate/effect";
import { Effect, Schema } from "effect";
import { getInitialMicrosteps, getMicrosteps } from "xstate";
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

test("routing: driver validates starts and observes a complete admitted trace without rejection", () =>
  runPromise(
    Effect.gen(function* driverRouting() {
      const input = { count: 1 };
      checkInput(machine, input);
      const witness = coverage(machine, ["pass"]);
      const actor = yield* createEffectActor(machine, { input });
      const trace = observe(actor, witness);
      yield* Effect.addFinalizer(() => Effect.sync(trace.close));
      assert.ok(actor.getSnapshot().matches("waiting"));
      witness.edge(getInitialMicrosteps(machine, input), "pass", "waiting");
      // A settled leaf must still be seen live even when an independent pure calculation reaches it.
      witness.edge(
        getMicrosteps(machine, actor.getSnapshot(), { type: "STEP" }),
        "waiting",
        "working"
      );
      yield* trace.send({ type: "STEP" });
      yield* trace.send({ type: "FINISH" });
      yield* waitFor(actor, (snapshot) => snapshot.matches("done"));
      trace.assertNoRejections();
      witness.assertComplete();
    }).pipe(Effect.scoped)
  ));
