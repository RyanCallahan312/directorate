import type { StationSetup } from "./machine.ts";

export const bootRegion = (setup: StationSetup) =>
  setup.createStateConfig("active.boot", {
    initial: "scanning",
    states: {
      // A boot scan that failed runs again; tools are refused meanwhile, naming why.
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
