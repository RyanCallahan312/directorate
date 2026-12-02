import { Context, Deferred, Effect, Schema } from "effect";

import type { RequestId } from "../../../platform/platform.ts";

export class StartCancelled extends Schema.TaggedError<
  StartCancelled,
  { readonly brand: unique symbol }
>()("StartCancelled", { message: Schema.String }) {}

const makeBindingCancellationLatches = () => {
  const cancellationLatches = new Map<RequestId, Deferred.Deferred<true>>();

  const latch = (requestId: RequestId) => {
    const existingLatch = cancellationLatches.get(requestId);

    if (existingLatch) {
      return existingLatch;
    }

    const firstUseLatch = Deferred.makeUnsafe<true>();
    cancellationLatches.set(requestId, firstUseLatch);

    return firstUseLatch;
  };

  return {
    checkCancelled: (requestId: RequestId | undefined) =>
      requestId === undefined
        ? Effect.void
        : Deferred.isDone(latch(requestId)).pipe(
            Effect.flatMap((cancelled) =>
              cancelled
                ? Effect.fail(
                    new StartCancelled({
                      message:
                        "The review was not started: its caller cancelled it before it committed.",
                    })
                  )
                : Effect.void
            )
          ),
    latch,
    release: (requestId: RequestId) =>
      Effect.sync(() => {
        cancellationLatches.delete(requestId);
      }),
    trip: (requestId: RequestId) =>
      Deferred.succeed(latch(requestId), true).pipe(Effect.asVoid),
  };
};

export class BindingCancellationLatches extends Context.Service<
  BindingCancellationLatches,
  ReturnType<typeof makeBindingCancellationLatches>
>()("directorate/BindingCancellationLatches") {}

export const activationLatches = Effect.sync(makeBindingCancellationLatches);
