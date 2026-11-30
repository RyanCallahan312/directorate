import { shipMachine } from "../../src/workflow/ship/machine/machine.ts";
import type { LiveMachine } from "./rules.ts";

export const ship = {
  chart: "31-ship-actor.mmd",
  excluded: [],
  exported: "shipMachine",
  machine: shipMachine,
  name: "Ship",
} satisfies LiveMachine;
