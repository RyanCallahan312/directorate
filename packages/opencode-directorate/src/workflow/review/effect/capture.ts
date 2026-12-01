import { createEffectLogic } from "@xstate/effect";
import { Effect, Option } from "effect";

import { currentEpochMillis } from "../../../platform/stored.ts";
import { ReviewJobs } from "../door-jobs.ts";
import { RequestInputSchema, TransactedSchema } from "../protocol.ts";

export const captureLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* capture() {
      const jobs = yield* ReviewJobs;
      const job = yield* jobs.take(input.requestId);

      return Option.isSome(job)
        ? yield* job.value
        : TransactedSchema.make({
            at: yield* currentEpochMillis,
            outcome: "cancelled",
            seal: undefined,
            version: undefined,
          });
    }),
  schemas: { input: RequestInputSchema, output: TransactedSchema },
});
