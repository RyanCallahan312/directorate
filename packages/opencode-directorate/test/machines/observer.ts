import { observerMachine } from "../../src/workflow/review/observer/machine/machine.ts";
import type { LiveMachine } from "./rules.ts";

export const observer = {
  excluded: [],
  exported: "observerMachine",
  machine: observerMachine,
  name: "observer",
} satisfies LiveMachine;
