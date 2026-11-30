import { isDrainLocation, isResubscription } from "../protocol.ts";
import type { StationSetup } from "./machine.ts";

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
                window: context.window,
              }),
              onDone: ({ actions, event, self }, enq) => {
                enq(actions.settle, { item: event.output.item, self });

                if (isDrainLocation(event.output.verdict)) {
                  enq.raise({ type: "SHUTDOWN" });
                }

                return {
                  context: { window: undefined },
                  target: "idle",
                };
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
          marking: {
            invoke: {
              input: ({ context, input }) => ({
                activation: context.activation,
                item: input.item,
                location: context.location,
                resubscribed: input.resubscribed,
              }),
              onDone: ({ actions, event, self }, enq) => {
                enq(actions.settle, { item: event.output.item, self });

                return {
                  context: { window: event.output.window },
                  target: "idle",
                };
              },
              src: "mark",
            },
            tags: ["busy"],
          },
          opening: {
            on: {
              SUBSCRIBED: ({ context, event }) => ({
                context: { subscription: "reopen" },
                input: {
                  item: event.item,
                  resubscribed: isResubscription(context.subscription),
                },
                target: "marking",
              }),
            },
            tags: ["busy"],
          },
        },
      },
    },
  });
