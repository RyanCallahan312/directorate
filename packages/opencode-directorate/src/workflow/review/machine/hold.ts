import type { ReviewSetup } from "./machine.ts";

export const holdRegion = (setup: ReviewSetup) =>
  setup.createStateConfig("open.hold", {
    initial: "held",
    states: {
      halted: {
        always: ({ context }) =>
          context.holding.seal.halted ? undefined : { target: "held" },
      },
      held: {
        always: ({ context }) =>
          context.holding.seal.halted ? { target: "halted" } : undefined,
      },
    },
  });
