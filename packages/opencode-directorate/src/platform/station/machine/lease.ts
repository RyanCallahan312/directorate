import type { StationSetup } from "#platform/station/machine/machine.ts";

export const leaseRegion = (setup: StationSetup) =>
  setup.createStateConfig("active.lease", {
    initial: "holding",
    states: {
      holding: {
        invoke: {
          input: ({ input }) => input,
          onDone: { target: "#stationDeposing" },
          src: "guard",
        },
      },
    },
  });
