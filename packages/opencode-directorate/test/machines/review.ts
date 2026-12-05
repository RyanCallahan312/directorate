import { reviewMachine } from "../../src/workflow/review/machine/machine.ts";
import { offeredOnlyIdle } from "./rules.ts";
import type { LiveMachine } from "./rules.ts";

export const review = {
  excluded: [
    offeredOnlyIdle(["ABANDON", "REPORT", "STORE_CHANGED", "TRANSACT"]),
  ],
  exported: "reviewMachine",
  machine: reviewMachine,
  name: "Review",
} satisfies LiveMachine;
