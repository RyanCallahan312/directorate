import { setupEffect } from "@xstate/effect";
import { Duration, Schema } from "effect";

import { beatLogic } from "../effect/beat.ts";
import { placeLogic } from "../effect/place.ts";
import { vacateLogic } from "../effect/vacate.ts";
import { HoldingLoss } from "../loss-listeners.ts";
import {
  AwaitingPlacement,
  BeatOutputSchema,
  HoldingContextSchema,
  leaseBeatInterval,
  LeaseInputSchema,
} from "../protocol.ts";
import { placingState } from "./placing.ts";

const setup = setupEffect({
  actions: { lose: () => HoldingLoss.use((notify) => notify) },
  actors: { beat: beatLogic, place: placeLogic, vacate: vacateLogic },
  delays: { heartbeat: () => Duration.toMillis(leaseBeatInterval) },
  schemas: {
    actions: { lose: { params: Schema.Struct({}) } },
    context: HoldingContextSchema,
    events: { RELEASE: Schema.Struct({}) },
    input: LeaseInputSchema,
  },
  states: {
    beating: {},
    failed: {},
    holding: {},
    lost: {},
    placing: {},
    refused: {},
    released: {},
    releasing: {},
  },
});

export type HoldingSetup = typeof setup;

export const holdingMachine = setup.createMachine({
  context: ({ input }) => ({
    placement: AwaitingPlacement.make({}),
    root: input.root,
    token: input.token,
  }),
  id: "holding",
  initial: "placing",
  states: {
    beating: {
      invoke: {
        input: ({ context }) => ({ root: context.root, token: context.token }),
        onDone: ({ event }) =>
          BeatOutputSchema.match(event.output, {
            LeaseKept: () => ({ target: "holding" as const }),
            LeaseLost: () => ({ target: "lost" as const }),
          }),
        onError: { target: "holding" },
        src: "beat",
      },
      on: { RELEASE: { target: "releasing" } },
    },
    failed: { type: "final" },
    holding: {
      after: { heartbeat: { target: "beating" } },
      on: { RELEASE: { target: "releasing" } },
    },
    lost: {
      entry: ({ actions, self }, enq) => {
        enq(actions.lose, { self });
      },
      type: "final",
    },
    placing: placingState(setup),
    refused: { type: "final" },
    released: { type: "final" },
    releasing: {
      invoke: {
        input: ({ context }) => ({ root: context.root, token: context.token }),
        onDone: { target: "released" },
        onError: { target: "released" },
        src: "vacate",
      },
      on: { RELEASE: {} },
    },
  },
});
