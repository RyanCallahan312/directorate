import type { PumpSetup } from "#platform/mailroom/pump/machine/machine.ts";
import {
  isGrantedAttempt,
  queuedIds,
  queues,
  Settlement,
  withoutQueued,
} from "#platform/mailroom/pump/protocol.ts";

export const claiming = (setup: PumpSetup) =>
  setup.createStateConfig("claiming", {
    invoke: {
      onDone: ({ actions, context, event, self }, enq) => {
        if (isGrantedAttempt(event.output)) {
          return { target: "#pump.hydrating" };
        }

        enq(actions.settle, {
          ids: queuedIds(context.queue),
          outcome: Settlement.Failed,
          self,
        });

        return { context: { ...context, queue: [] }, target: "stopped" };
      },
      onError: {
        input: { outcome: Settlement.Failed },
        target: "#pump.stopping",
      },
      src: "attempt",
    },
    on: {
      CANCEL: ({ actions, context, event, self }, enq) => {
        if (!queues(context, event.id)) {
          return noTransition;
        }

        enq(actions.settle, {
          ids: [event.id],
          outcome: Settlement.Cancelled,
          self,
        });

        const rest = withoutQueued(context, event.id);

        return rest.queue.length
          ? { context: rest }
          : {
              context: rest,
              input: { outcome: Settlement.Requeue },
              target: "#pump.stopping",
            };
      },
      CLOSE: {
        input: { outcome: Settlement.Requeue },
        target: "#pump.stopping",
      },
    },
    tags: ["busy"],
  });

const noTransition = undefined;
