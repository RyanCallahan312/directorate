import { Deferred, Effect, Option } from "effect";

import type { RequestId } from "../../platform/platform.ts";

export const reviewCancellation = () => {
  const cancellationLatches = new Map<RequestId, Deferred.Deferred<true>>();

  return {
    forget: (requestId: RequestId) => cancellationLatches.delete(requestId),
    latchOf: (requestId: RequestId) =>
      Option.fromNullishOr(cancellationLatches.get(requestId)),
    register: (requestId: RequestId, latch: Deferred.Deferred<true>) => {
      cancellationLatches.set(requestId, latch);
    },
    trip: (requestId: RequestId) =>
      Effect.suspend(() => {
        const latch = cancellationLatches.get(requestId);

        return latch ? Deferred.succeed(latch, true) : Effect.void;
      }).pipe(Effect.asVoid),
  };
};

export const forgetReviewLatch =
  (cancels: ReturnType<typeof reviewCancellation>) =>
  (requestId: RequestId | undefined) =>
    Effect.sync(() => {
      if (requestId !== undefined) {
        cancels.forget(requestId);
      }
    });
