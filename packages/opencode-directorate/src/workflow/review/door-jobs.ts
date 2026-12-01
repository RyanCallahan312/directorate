import { Context, Effect, Option } from "effect";

import type { RequestId } from "../../platform/platform.ts";
import type { DoorJob } from "./protocol.ts";

export const reviewJobs = () => {
  const doorJobs = new Map<RequestId, DoorJob>();

  return {
    discardQueued: (requestId: RequestId) => doorJobs.delete(requestId),
    queue: (requestId: RequestId, job: DoorJob) => {
      doorJobs.set(requestId, job);
    },
    take: (requestId: RequestId) =>
      Effect.sync(() => {
        const job = doorJobs.get(requestId);
        doorJobs.delete(requestId);

        return Option.fromNullishOr(job);
      }),
  };
};

export class ReviewJobs extends Context.Service<
  ReviewJobs,
  ReturnType<typeof reviewJobs>
>()("directorate/ReviewJobs") {}
