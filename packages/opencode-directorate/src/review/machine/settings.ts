import { unserved } from "#review/machine/context.ts";
import type { ReviewSetup } from "#review/machine/machine.ts";

export const settingsRegion = (setup: ReviewSetup) =>
  setup.createStateConfig("open.settings", {
    initial: "unloaded",
    states: {
      frozen: {
        on: {
          GET_SETTINGS_LINE: ({ actions, event, input, self }, enq) => {
            enq(actions.line, {
              line: input.line,
              requestIds: [event.requestId],
              self,
              served: true,
            });
          },
        },
      },
      loading: {
        invoke: {
          input: ({ context }) => ({
            id: context.id,
            seal: context.holding.seal,
          }),
          onDone: ({ actions, context, event, self }, enq) => {
            enq(actions.line, {
              line: event.output.line,
              requestIds: context.asking,
              self,
              served: true,
            });

            const cleared = { ...context, asking: [] };

            return event.output.frozen
              ? {
                  context: cleared,
                  input: { line: event.output.line },
                  target: "frozen",
                }
              : { context: cleared, target: "unloaded" };
          },
          onError: ({ actions, context, self }, enq) => {
            enq(actions.line, { ...unserved(context.asking), self });

            return {
              context: { ...context, asking: [] },
              target: "unloaded",
            };
          },
          src: "settings",
        },
        on: {
          GET_SETTINGS_LINE: ({ context, event }) => ({
            context: {
              ...context,
              asking: [...context.asking, event.requestId],
            },
          }),
        },
      },
      unloaded: {
        on: {
          GET_SETTINGS_LINE: ({ context, event }) => ({
            context: {
              ...context,
              asking: [...context.asking, event.requestId],
            },
            target: "loading",
          }),
        },
      },
    },
  });
