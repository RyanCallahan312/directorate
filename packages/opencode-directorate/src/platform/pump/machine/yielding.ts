import { Settlement } from "../protocol.ts";
import type { PumpSetup } from "./machine.ts";
import { queuedIds } from "./queue.ts";

export const yielding = (setup: PumpSetup) =>
  setup.createStateConfig("yielding", {
    entry: ({ actions, context, self }, enq) => {
      enq(actions.settle, {
        ids: queuedIds(context.queue),
        outcome: Settlement.Requeue,
        self,
      });

      return { context: { ...context, queue: [] } };
    },
    id: "pump.yielding",
    invoke: {
      input: ({ input }) => input,
      onDone: { target: "stopping" },
      onError: { target: "stopping" },
      src: "flush",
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
