import { isShipRunning } from "../state.ts";
import type { ShipSetup } from "./machine.ts";

export const watchRegion = (setup: ShipSetup) =>
  setup.createStateConfig("live.watch", {
    initial: "armed",
    states: {
      armed: {
        after: {
          watch: ({ context }) => ({
            context: {
              ...context,
              due: {
                reconcile:
                  context.due.reconcile ||
                  context.attachPending ||
                  (context.owned &&
                    context.ship !== undefined &&
                    isShipRunning(context.ship)),
              },
            },
            reenter: true,
            target: "armed",
          }),
        },
      },
    },
  });
