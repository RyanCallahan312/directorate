import { shipMachine } from "../../src/workflow/ship/machine/machine.ts";
import type { LiveMachine } from "./rules.ts";

export const ship = {
  excluded: [],
  exported: "shipMachine",
  machine: shipMachine,
  name: "Ship",
} satisfies LiveMachine;
