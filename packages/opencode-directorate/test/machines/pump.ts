import { pumpMachine } from "../../src/platform/mailroom/pump/machine/machine.ts";
import type { LiveMachine } from "./rules.ts";

export const pump = {
  excluded: [],
  exported: "pumpMachine",
  machine: pumpMachine,
  name: "Pump",
} satisfies LiveMachine;
