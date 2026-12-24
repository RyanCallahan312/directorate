import type { StationSetup } from "#platform/station/machine/machine.ts";
import { isDrainLocation } from "#platform/station/protocol.ts";

export const tapRegion = (setup: StationSetup) =>
  setup.createStateConfig("active.tap", {
    initial: "subscribing",
    states: {
      backoff: {
        after: { backoff: { target: "subscribing" } },
      },
      subscribing: {
        initial: "opening",
        invoke: {
          onDone: { target: "backoff" },
          onError: { target: "backoff" },
          src: "events",
        },
        states: {
          handling: {
            invoke: {
              input: ({ context, input }) => ({
                activation: context.activation,
                item: input.item,
                location: context.location,
              }),
              onDone: ({ actions, event, self }, enq) => {
                if (isDrainLocation(event.output.outcome)) {
                  enq.raise({ type: "SHUTDOWN" });

                  return noTransition;
                }

                enq(actions.settle, { item: event.output.item, self });

                return { target: "idle" };
              },
              src: "route",
            },
            tags: ["busy"],
          },
          idle: {
            on: {
              ITEM: ({ event }) => ({
                input: { item: event.item },
                target: "handling",
              }),
            },
          },
          opening: {
            on: {
              SUBSCRIBED: ({ actions, context, event, self }, enq) => {
                enq(actions.openTap, {
                  ...context,
                  item: event.item,
                  self,
                });

                return { target: "idle" };
              },
            },
            tags: ["busy"],
          },
        },
      },
    },
  });

const noTransition = undefined;
