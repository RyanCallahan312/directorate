import type { PumpSetup } from "#platform/mailroom/pump/machine/machine.ts";
import { queuedIds } from "#platform/mailroom/pump/protocol.ts";

export const stopping = (setup: PumpSetup) =>
  setup.createStateConfig("stopping", {
    entry: ({ actions, context, input, self }, enq) => {
      enq(actions.settle, {
        ids: queuedIds(context.queue),
        outcome: input.outcome,
        self,
      });

      return { context: { ...context, queue: [] } };
    },
    id: "pump.stopping",
    invoke: {
      onDone: { target: "stopped" },
      onError: { target: "stopped" },
      src: "stop",
    },
    on: {
      CANCEL: {},
      CLOSE: {},
      END: {},
      ENVELOPE: ({ actions, event, input, self }, enq) => {
        enq(actions.settle, {
          ids: [event.id],
          outcome: input.outcome,
          self,
        });
      },
    },
    tags: ["busy"],
  });
