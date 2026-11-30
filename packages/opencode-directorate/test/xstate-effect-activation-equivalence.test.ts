import assert from "node:assert/strict";
import { test } from "node:test";

import { setupEffect } from "@xstate/effect";
import { Arbitrary, Effect, Schema } from "effect";
import { initialTransition, transition } from "xstate";
import type { AnyMachineSnapshot, AnyStateMachine } from "xstate";

import { drainLogic } from "../src/platform/activation/effect/drain.ts";
import { activationMachine as proposed } from "../src/platform/activation/machine/machine.ts";
import { check } from "./property.ts";

const previous = setupEffect({
  actors: { drain: drainLogic },
  schemas: {
    context: Schema.Struct({ resume: Schema.Boolean }),
    events: {
      FENCE: Schema.Struct({}),
      RESUME: Schema.Struct({}),
      SUSPEND: Schema.Struct({}),
    },
  },
}).createMachine({
  context: { resume: false },
  id: "activation",
  initial: "open",
  states: {
    drained: { type: "final" },
    fenced: {
      invoke: { onDone: { target: "drained" }, src: "drain" },
      on: { FENCE: {}, RESUME: {}, SUSPEND: {} },
      tags: ["busy"],
    },
    open: {
      on: {
        FENCE: { target: "fenced" },
        RESUME: {},
        SUSPEND: { target: "standingDown" },
      },
    },
    standingDown: {
      invoke: {
        onDone: ({ context }) => ({
          context: { ...context, resume: false },
          target: context.resume ? "open" : "suspended",
        }),
        src: "drain",
      },
      on: {
        FENCE: { target: "fenced" },
        RESUME: ({ context }) => ({ context: { ...context, resume: true } }),
        SUSPEND: ({ context }) => ({ context: { ...context, resume: false } }),
      },
      tags: ["busy"],
    },
    suspended: {
      on: {
        FENCE: { target: "fenced" },
        RESUME: { target: "open" },
        SUSPEND: {},
      },
    },
  },
});

const Commands = Schema.Literals(["FENCE", "RESUME", "SUSPEND", "DRAIN"]);

const advance = (
  machine: AnyStateMachine,
  snapshot: AnyMachineSnapshot,
  command: typeof Commands.Type
) => {
  if (command !== "DRAIN") {
    return transition(machine, snapshot, { type: command })[0];
  }

  const drain = snapshot.nodes.find((node) => node.invoke.length)?.invoke[0];

  return drain === undefined
    ? snapshot
    : transition(machine, snapshot, {
        actorId: drain.id,
        output: undefined,
        type: `xstate.done.actor.${drain.id}`,
      })[0];
};

const projection = (snapshot: AnyMachineSnapshot, reopen: boolean) => ({
  busy: snapshot.hasTag("busy"),
  reopen: snapshot.matches("standingDown") && reopen,
  state: snapshot.nodes.find((node) => node.path.length === 1)?.key,
  status: snapshot.status,
});

test("nested intent preserves activation routing over 10,000 fixed-seed command words", () =>
  Effect.runPromise(
    check(
      Arbitrary.array(Arbitrary.schema(Commands), { maxLength: 30 }),
      (commands) => {
        let [before] = initialTransition(previous);
        let [next] = initialTransition(proposed);

        for (const command of commands) {
          before = advance(previous, before, command);
          next = advance(proposed, next, command);
          assert.deepEqual(
            projection(next, next.matches("standingDown.reopen")),
            projection(before, before.context.resume)
          );
        }

        return true;
      },
      { runs: 10_000, seed: 0x57_a1 }
    ).pipe(Effect.asVoid)
  ));
