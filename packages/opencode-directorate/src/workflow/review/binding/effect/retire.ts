import { createEffectLogic } from "@xstate/effect";
import { Effect } from "effect";

import { Records } from "../../../../records/records.ts";
import { answering, RetireReplacedReview } from "../ports.ts";
import { RetireInputSchema, NoOutputSchema } from "../protocol.ts";

export const retireLogic = createEffectLogic({
  effect: ({ input }) =>
    answering(
      input.requestId,
      Effect.gen(function* retire() {
        const autoReport = yield* RetireReplacedReview;
        const store = yield* Records;
        const { prior } = input;

        if (!prior) {
          return;
        }

        const current = yield* store.find(prior.id);

        if (
          !current ||
          current.reportedAt ||
          current.ownerSession !== input.session
        ) {
          return;
        }

        yield* autoReport(
          prior.id,
          "abandoned for a new review",
          input.session
        );
      })
    ),
  schemas: { input: RetireInputSchema, output: NoOutputSchema },
});
