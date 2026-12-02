import { reviewMachine } from "../../src/workflow/review/machine/machine.ts";
import { offeredOnlyIdle } from "./rules.ts";
import type { LiveMachine } from "./rules.ts";

export const review = {
  chart: "30-review-actor.mmd",
  excluded: [
    offeredOnlyIdle([
      "AUTO_REPORT",
      "REFRESH",
      "REPORT",
      "STORE_CHANGED",
      "TRANSACT",
    ]),
    {
      events: Object.keys(reviewMachine.schemas?.events ?? {}),
      when: ({ leaves }) => leaves.includes("restore"),
      why: "`restore` is eventless: its `always` leaves it in the step that enters it, so no event is processed there",
    },
  ],
  exported: "reviewMachine",
  machine: reviewMachine,
  name: "Review",
} satisfies LiveMachine;
