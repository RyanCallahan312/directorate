import { activationMachine } from "../../src/platform/activation/machine/machine.ts";
import type { LiveMachine } from "./rules.ts";

export const activation = {
  chart: "34-activation.mmd",
  excluded: [],
  exported: "activationMachine",
  machine: activationMachine,
  name: "activation",
} satisfies LiveMachine;
