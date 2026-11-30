import { Settlement } from "../protocol.ts";
import type { PumpSetup } from "./machine.ts";
import { queuedIds } from "./queue.ts";

export const hydrating = (setup: PumpSetup) =>
  setup.createStateConfig("hydrating", {
    id: "pump.hydrating",
    invoke: {
      input: ({ context }) => ({ holder: context.holder }),
      onDone: ({ actions, context, event, self }, enq) => {
        if (event.output) {
          return { target: "live" };
        }

        enq(actions.settle, {
          ids: queuedIds(context.queue),
          outcome: Settlement.Failed,
          self,
        });

        return { context: { ...context, queue: [] }, target: "stopping" };
      },
      onError: ({ actions, context, self }, enq) => {
        enq(actions.settle, {
          ids: queuedIds(context.queue),
          outcome: Settlement.Failed,
          self,
        });

        return { context: { ...context, queue: [] }, target: "stopping" };
      },
      src: "hydrate",
    },
    tags: ["busy"],
  });
