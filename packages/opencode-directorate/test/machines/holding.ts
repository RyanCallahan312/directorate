import { holdingMachine } from "../../src/records/lease/machine/machine.ts";
import type { LiveMachine } from "./rules.ts";

export const holding = {
  chart: "35-lease-holding.mmd",
  excluded: [],
  exported: "holdingMachine",
  machine: holdingMachine,
  name: "lease holding",
} satisfies LiveMachine;
