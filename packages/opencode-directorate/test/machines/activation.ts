import { activationMachine } from "../../src/platform/activation/machine/machine.ts";
import type { LiveMachine } from "./rules.ts";

export const activation = {
  excluded: [],
  exported: "activationMachine",
  machine: activationMachine,
  name: "activation",
} satisfies LiveMachine;
