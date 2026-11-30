import { Settlement, isGrantedAttempt, isHeld } from "../protocol.ts";
import type { PumpSetup } from "./machine.ts";
import { queuedIds, queues, withoutQueued } from "./queue.ts";

const CLAIM_ATTEMPTS = 3;

// Claims the key, asking another holder to step down between tries (three tries at most, each wait capped at 30
// seconds). A close here stops at once, and so does the last caller giving up: nobody waits for the key any more.
export const claiming = (setup: PumpSetup) =>
  setup.createStateConfig("claiming", {
    initial: "asking",
    on: {
      CANCEL: ({ actions, context, event, self }, enq) => {
        if (!queues(context, event.id)) {
          return;
        }

        enq(actions.settle, {
          ids: [event.id],
          outcome: Settlement.Cancelled,
          self,
        });

        const rest = withoutQueued(context, event.id);

        return rest.queue.length
          ? { context: rest }
          : { context: rest, target: "#pump.stopping" };
      },
      CLOSE: { target: "#pump.stopping" },
    },
    states: {
      asking: {
        invoke: {
          input: ({ context }) => ({ holder: context.holder }),
          onDone: ({ actions, context, event, self }, enq) => {
            if (isGrantedAttempt(event.output)) {
              return { target: "#pump.hydrating" };
            }

            if (isHeld(event.output) && context.tries + 1 < CLAIM_ATTEMPTS) {
              return {
                context: { ...context, tries: context.tries + 1 },
                target: "waiting",
              };
            }

            enq(actions.settle, {
              ids: queuedIds(context.queue),
              outcome: Settlement.Failed,
              self,
            });

            return {
              context: { ...context, queue: [] },
              target: "#pump.stopping",
            };
          },
          src: "attempt",
        },
      },
      // The holder's step-down: this Pump stops waiting after the close cap, and the claim stays the holder's.
      waiting: {
        invoke: {
          input: ({ context }) => ({ holder: context.holder }),
          onDone: { target: "asking" },
          onError: { target: "asking" },
          src: "wait",
        },
      },
    },
    tags: ["busy"],
  });
