import type { BindingSetup } from "./machine.ts";

export const clearingState = (setup: BindingSetup) =>
  setup.createStateConfig("clearing", {
    initial: "draining",
    invoke: {
      input: ({ context }) => ({
        clears: context.clears,
        session: context.session,
      }),
      onDone: ({ context, event }, enq) => {
        enq.raise({ type: "CLEAR_BATCH_DONE" });

        return {
          context: { ...context, clears: context.clears.slice(event.output) },
        };
      },
      onError: ({ context }, enq) => {
        enq.raise({ type: "CLEAR_BATCH_DONE" });

        return { context: { ...context, clears: [] } };
      },
      src: "clear",
    },
    states: {
      draining: {
        on: {
          CLEAR_BATCH_DONE: { target: "#binding.idle" },
          YIELD: { target: "yielding" },
        },
      },
      yielding: {
        on: {
          CLEAR_BATCH_DONE: { target: "#binding.released" },
          YIELD: {},
        },
      },
    },
    tags: ["busy"],
  });
