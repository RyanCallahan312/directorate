import { Settlement } from "../protocol.ts";
import type { PumpSetup } from "./machine.ts";
import { queuedIds } from "./queue.ts";

// Closes the actor's Scope, joining any commit it runs, then releases the claim: only now may another activation
// hydrate the key. Whatever still waits moves to a fresh Pump.
export const stopping = (setup: PumpSetup) =>
  setup.createStateConfig("stopping", {
    entry: ({ actions, context, self }, enq) => {
      enq(actions.settle, {
        ids: queuedIds(context.queue),
        outcome: Settlement.Requeue,
        self,
      });

      return { context: { ...context, queue: [] } };
    },
    id: "pump.stopping",
    invoke: {
      input: ({ context }) => ({ holder: context.holder }),
      onDone: { target: "stopped" },
      onError: { target: "stopped" },
      src: "stop",
    },
    on: {
      CANCEL: {},
      CLOSE: {},
      END: {},
      ENVELOPE: ({ actions, event, self }, enq) => {
        enq(actions.settle, {
          ids: [event.id],
          outcome: Settlement.Requeue,
          self,
        });
      },
      STEP_DOWN: {},
    },
    tags: ["busy"],
  });
