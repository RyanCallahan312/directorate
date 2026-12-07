import { createEffectLogic, setupEffect } from "@xstate/effect";
import { Context } from "effect";
import type { Effect } from "effect";

import { standingDown } from "#platform/mailroom/activation/machine/standing-down.ts";
import {
  ActivationContext,
  ActivationEvents,
  ActivationInternalEvents,
  ActivationStates,
  DrainOutput,
} from "#platform/mailroom/activation/protocol.ts";

export const activationDesk = (drain: Effect.Effect<void>) => ({ drain });

export class ActivationDesk extends Context.Service<
  ActivationDesk,
  ReturnType<typeof activationDesk>
>()("directorate/ActivationDesk") {}

const drainLogic = createEffectLogic({
  effect: ActivationDesk.use((desk) => desk.drain),
  schemas: { output: DrainOutput },
});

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
