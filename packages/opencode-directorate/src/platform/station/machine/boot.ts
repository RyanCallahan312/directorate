import type { StationSetup } from "#platform/station/machine/machine.ts";

export const bootRegion = (setup: StationSetup) =>
  setup.createStateConfig("active.boot", {
    initial: "scanning",
    states: {
      failed: {
        after: { recheck: { target: "scanning" } },
      },
      ready: { tags: ["ready"] },
      scanning: {
        invoke: {
          onDone: { target: "ready" },
          onError: { target: "failed" },
          src: "boot",
        },
        tags: ["busy"],
      },
    },
  });
