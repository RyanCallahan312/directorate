import { Duration } from "effect";

import { outstandingDispatches } from "../../../feature/dispatch/lifecycle.ts";
import { eligibleForOwnerWake } from "../effect/probe.ts";
import type { ReviewSetup } from "./machine.ts";

export const REVIEW_WATCH = Duration.seconds(30);

export const watchRegion = (setup: ReviewSetup) =>
  setup.createStateConfig("open.watch", {
    initial: "armed",
    states: {
      armed: {
        after: {
          watch: ({ context }) => ({
            context: {
              ...context,
              due: {
                ...context.due,
                fresh: true,
                reconcile:
                  context.due.reconcile ||
                  outstandingDispatches(context.holding.seal).length > 0,
                vigil:
                  context.due.vigil ||
                  eligibleForOwnerWake(context.holding.seal, context.loadedAt),
              },
            },
            reenter: true,
            target: "armed",
          }),
        },
      },
    },
  });
