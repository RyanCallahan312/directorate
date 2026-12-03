import { bindingMachine } from "../../src/workflow/review/binding/machine/machine.ts";
import { offeredOnlyIdle } from "./rules.ts";
import type { LiveMachine } from "./rules.ts";

export const binding = {
  chart: "06-review-custody.mmd",
  excluded: [offeredOnlyIdle(["START"])],
  exported: "bindingMachine",
  machine: bindingMachine,
  name: "Binding",
} satisfies LiveMachine;
