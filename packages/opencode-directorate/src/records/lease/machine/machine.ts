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

/**
 * One process's holding of one root's lease: placed whole, then held, a heartbeat refreshing it HEARTBEAT_MS after each
 * one (a delay on the Effect Clock), until its last user releases it, which vacates the file, or a heartbeat finds it
 * gone or another holder's (`lost`). A live holder elsewhere refuses it (`refused`); a root it cannot write at all fails
 * it (`failed`). A release asked while it is placing waits in context for placing to end; one asked while it beats
 * stops the beat and vacates.
 *
 *   placing ──placed──▶ holding ──after 15 s──▶ beating ──still ours──▶ holding
 *      │                   │ RELEASE              │ RELEASE ──▶ releasing ──▶ released
 *      │ held elsewhere /  ▼                      │ gone or another's
 *      ▼ unwritable     releasing ──▶ released    ▼
 *   refused | failed                            lost
 */
export const holdingMachine = setup.createMachine({
  context: ({ input }) => ({
    placement: AwaitingPlacement.make({}),
    root: input.root,
    token: input.token,
  }),
  id: "holding",
  initial: "placing",
  states: {
    // A heartbeat: one that finds the lease still this holding's (or cannot tell) holds it HEARTBEAT_MS more.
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
