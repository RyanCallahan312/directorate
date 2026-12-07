import type { ActivationSetup } from "#platform/mailroom/activation/machine/machine.ts";

export const standingDown = (setup: ActivationSetup) =>
  setup.createStateConfig("standingDown", {
    initial: "remainSuspended",
    invoke: {
      onDone: (_, enq) => {
        enq.raise({ type: "DRAIN_COMPLETE" });
      },
      src: "drain",
    },
    on: { FENCE: { target: "#activation.fenced" } },
    states: {
      remainSuspended: {
        on: {
          DRAIN_COMPLETE: { target: "#activation.suspended" },
          RESUME: { target: "reopen" },
          SUSPEND: {},
        },
      },
      reopen: {
        on: {
          DRAIN_COMPLETE: { target: "#activation.open" },
          RESUME: {},
          SUSPEND: { target: "remainSuspended" },
        },
      },
    },
    tags: ["busy"],
  });
