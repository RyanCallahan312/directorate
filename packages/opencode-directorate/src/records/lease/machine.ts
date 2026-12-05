import { createEffectLogic, setupEffect } from "@xstate/effect";
import { Context, Duration, Schema } from "effect";
import type { Effect } from "effect";
import type { SnapshotFrom } from "xstate";

import { LeaseFile } from "#records/lease/file.ts";
import {
  BeatOutputSchema,
  HoldingContextSchema,
  leaseBeatInterval,
  LeaseInputSchema,
  LeaseUnplaced,
  PlacementSchema,
  PlaceOutputSchema,
  VacateOutputSchema,
} from "#records/lease/protocol.ts";

export class HoldingLoss extends Context.Service<
  HoldingLoss,
  Effect.Effect<void>
>()("directorate/HoldingLoss") {}

const beatLogic = createEffectLogic({
  effect: ({ input }) =>
    LeaseFile.use((file) => file.beat(input.root, input.token)),
  schemas: { input: LeaseInputSchema, output: BeatOutputSchema },
});

const placeLogic = createEffectLogic({
  effect: ({ input }) =>
    LeaseFile.use((file) => file.place(input.root, input.token)),
  schemas: { input: LeaseInputSchema, output: PlaceOutputSchema },
});

const vacateLogic = createEffectLogic({
  effect: ({ input }) =>
    LeaseFile.use((file) => file.vacate(input.root, input.token)),
  schemas: { input: LeaseInputSchema, output: VacateOutputSchema },
});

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
    placing: { states: { awaiting: {}, releasing: {} } },
    refused: {},
    released: {},
    releasing: {},
  },
});

export const holdingMachine = setup.createMachine({
  context: ({ input }) => input,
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
    placing: {
      initial: "awaiting",
      invoke: {
        input: ({ context }) => ({ root: context.root, token: context.token }),
        onDone: ({ event, self }) =>
          PlacementSchema.match(event.output, {
            HeldElsewhere: (placement) => ({
              context: { placement },
              target: "refused" as const,
            }),
            LeaseUnplaced: (placement) => ({
              context: { placement },
              target: "failed" as const,
            }),
            Placed: (placement) => ({
              context: { placement },
              target: self.getSnapshot().matches({ placing: "releasing" })
                ? ("releasing" as const)
                : ("holding" as const),
            }),
          }),
        onError: () => ({
          context: {
            placement: new LeaseUnplaced({ message: "placing the lease died" }),
          },
          target: "failed",
        }),
        src: "place",
      },
      states: {
        awaiting: { on: { RELEASE: { target: "releasing" } } },
        releasing: { on: { RELEASE: {} } },
      },
    },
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

type HoldingSnapshot = SnapshotFrom<typeof holdingMachine>;

const activeStatus = Schema.is(
  Schema.Struct({ status: Schema.Literal("active") })
);

export const holdingIsLive = (snapshot: HoldingSnapshot) =>
  activeStatus(snapshot);

export const holdingStopped = (snapshot: HoldingSnapshot) =>
  !holdingIsLive(snapshot);

export const placementSettled = (snapshot: HoldingSnapshot) =>
  !snapshot.matches("placing");

export const leaseWasPlaced = (snapshot: HoldingSnapshot) =>
  snapshot.matches("holding") || snapshot.matches("beating");

export const leaseWasLost = (snapshot: HoldingSnapshot) =>
  snapshot.matches("lost");

export const holdingAcceptsUsers = (snapshot: HoldingSnapshot) =>
  holdingIsLive(snapshot) &&
  (leaseWasPlaced(snapshot) || snapshot.matches({ placing: "awaiting" }));

export const placementEvidence = (snapshot: HoldingSnapshot) =>
  snapshot.context.placement;
