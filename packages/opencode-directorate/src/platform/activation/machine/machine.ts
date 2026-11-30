import { setupEffect } from "@xstate/effect";

import { drainLogic } from "../effect/drain.ts";
import {
  ActivationContext,
  ActivationEvents,
  ActivationInternalEvents,
  ActivationStates,
} from "../protocol.ts";
import { standingDown } from "./standing-down.ts";

const setup = setupEffect({
  actors: { drain: drainLogic },
  schemas: {
    context: ActivationContext,
    events: ActivationEvents,
    internalEvents: ActivationInternalEvents,
  },
  states: ActivationStates,
});

export type ActivationSetup = typeof setup;

/**
 * Whether this activation takes commands. `open` does. Standing down (the server lost its lease), every Pump stops,
 * then it is `suspended` until resumed; a resume asked while it still stands down applies once it has. Fenced (closing),
 * every Pump stops, and it ends `drained`.
 */
export const activationMachine = setup.createMachine({
  context: {},
  id: "activation",
  initial: "open",
  states: {
    drained: { type: "final" },
    fenced: {
      id: "activation.fenced",
      invoke: { onDone: { target: "drained" }, src: "drain" },
      on: { FENCE: {}, RESUME: {}, SUSPEND: {} },
      tags: ["busy"],
    },
    open: {
      id: "activation.open",
      on: {
        FENCE: { target: "fenced" },
        RESUME: {},
        SUSPEND: { target: "standingDown" },
      },
    },
    standingDown: standingDown(setup),
    suspended: {
      id: "activation.suspended",
      on: {
        FENCE: { target: "fenced" },
        RESUME: { target: "open" },
        SUSPEND: {},
      },
    },
  },
});
