import { Settlement } from "../protocol.ts";
import type { PumpSetup } from "./machine.ts";

export const hydrating = (setup: PumpSetup) =>
  setup.createStateConfig("hydrating", {
    id: "pump.hydrating",
    invoke: {
      onDone: ({ event }) =>
        event.output
          ? { target: "live" }
          : { input: { outcome: Settlement.Failed }, target: "#pump.stopping" },
      onError: {
        input: { outcome: Settlement.Failed },
        target: "#pump.stopping",
      },
      src: "hydrate",
    },
    tags: ["busy"],
  });
