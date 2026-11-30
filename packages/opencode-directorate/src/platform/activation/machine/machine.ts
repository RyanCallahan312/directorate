import { setupEffect } from "@xstate/effect";
import { Schema } from "effect";

import { drainLogic } from "../effect/drain.ts";

/**
 * Whether this activation takes commands. `open` does. Standing down (the server lost its lease), every Pump stops,
 * then it is `suspended` until resumed; a resume asked while it still stands down applies once it has. Fenced (closing),
 * every Pump stops, and it ends `drained`.
 */
export const activationMachine = setupEffect({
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
