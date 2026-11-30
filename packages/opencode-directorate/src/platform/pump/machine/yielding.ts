import type { PumpSetup } from "./machine.ts";
import { queuedIds } from "./queue.ts";

// The actor hears it is being stopped and finishes what it queued (10 seconds at most); whatever still waits moves
// to a fresh Pump.
export const yielding = (setup: PumpSetup) =>
  setup.createStateConfig("yielding", {
    entry: ({ actions, context, self }, enq) => {
      enq(actions.settle, {
        ids: queuedIds(context.queue),
        outcome: "requeue",
        self,
      });

      return { context: { ...context, queue: [] } };
    },
    id: "pump.yielding",
    invoke: {
      input: ({ context }) => ({ flush: context.flush }),
      onDone: { target: "stopping" },
      onError: { target: "stopping" },
      src: "flush",
    },
    on: {
      CANCEL: {},
      CLOSE: {},
      END: {},
      ENVELOPE: ({ actions, event, self }, enq) => {
        enq(actions.settle, { ids: [event.id], outcome: "requeue", self });
      },
      STEP_DOWN: {},
    },
    tags: ["busy"],
  });
