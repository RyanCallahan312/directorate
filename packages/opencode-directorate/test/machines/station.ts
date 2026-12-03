import { stationMachine } from "../../src/platform/station/machine/machine.ts";
import type { LiveMachine } from "./rules.ts";

export const station = {
  chart: "28-plugin-activation.mmd",
  excluded: [
    {
      events: ["SUBSCRIBED"],
      when: ({ leaves }) => !leaves.includes("active.tap.subscribing.opening"),
      why: "only the `events` stream invoked in active.tap.subscribing sends it, once, as the stream's first item, which `opening` takes; outside subscribing the stream is stopped",
    },
    {
      events: ["ITEM"],
      when: ({ leaves }) => !leaves.includes("active.tap.subscribing.idle"),
      why: "only the `events` stream invoked in active.tap.subscribing sends it, and its gate lets the next item out only once the one before it settled (marking's and handling's onDone), which lands in `idle`; outside subscribing the stream is stopped",
    },
  ],
  exported: "stationMachine",
  machine: stationMachine,
  name: "Station",
} satisfies LiveMachine;
