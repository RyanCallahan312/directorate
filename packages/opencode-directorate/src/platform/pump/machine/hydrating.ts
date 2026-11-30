import { Settlement } from "../protocol.ts";
import type { PumpSetup } from "./machine.ts";
import { queuedIds } from "./queue.ts";

// Creates the actor in the Pump's Scope. It goes live only while the activation takes commands and the claim is
// still this holder's; otherwise its Scope closes and the claim goes back. A handover asked meanwhile waits in the
// queue behind what came before it.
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
