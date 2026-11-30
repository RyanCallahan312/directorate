import { observerMachine } from "../../src/workflow/review/observer/machine/machine.ts";
import type { LiveMachine } from "./rules.ts";

export const observer = {
  chart: "36-review-observer.mmd",
  excluded: [],
  exported: "observerMachine",
  machine: observerMachine,
  name: "observer",
} satisfies LiveMachine;
