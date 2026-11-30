import {
  LeaseUnplaced,
  PlacementSchema,
  ReleaseAfterPlacement,
  releaseQueued,
} from "../protocol.ts";
import type { HoldingSetup } from "./machine.ts";

export const placingState = (setup: HoldingSetup) =>
  setup.createStateConfig("placing", {
    invoke: {
      input: ({ context }) => ({ root: context.root, token: context.token }),
      onDone: ({ context, event }) =>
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
            target: releaseQueued(context.placement)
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
    on: {
      RELEASE: () => ({
        context: { placement: ReleaseAfterPlacement.make({}) },
      }),
    },
  });
