import { pumpMachine } from "../../src/platform/pump/machine/machine.ts";
import type { LiveMachine } from "./rules.ts";

export const pump = {
  chart: "33-pump.mmd",
  excluded: [],
  exported: "pumpMachine",
  machine: pumpMachine,
  name: "Pump",
} satisfies LiveMachine;
