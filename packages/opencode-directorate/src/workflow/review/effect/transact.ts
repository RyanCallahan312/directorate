import { createEffectLogic } from "@xstate/effect";
import { Effect, Option } from "effect";

import { ReviewJobs } from "../door-jobs.ts";
import { adopted } from "../door.ts";
import { RequestInputSchema, TransactedSchema } from "../protocol.ts";

export const transactLogic = createEffectLogic({
  effect: ({ input }) =>
    Effect.gen(function* transact() {
      const jobs = yield* ReviewJobs;
      const job = yield* jobs.take(input.requestId);

      return Option.isSome(job)
        ? yield* job.value
        : yield* adopted(input.id, "cancelled");
    }),
  schemas: { input: RequestInputSchema, output: TransactedSchema },
});
