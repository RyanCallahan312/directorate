import { holdingMachine } from "../../src/records/lease/machine/machine.ts";
import type { LiveMachine } from "./rules.ts";

export const holding = {
  excluded: [],
  exported: "holdingMachine",
  machine: holdingMachine,
  name: "lease holding",
} satisfies LiveMachine;
