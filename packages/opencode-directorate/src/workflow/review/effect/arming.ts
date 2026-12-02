import { Context, Deferred, Effect, Ref } from "effect";

import { currentEpochMillis } from "../../../platform/stored.ts";
import type { EpochMillis } from "../../../platform/stored.ts";

export const reviewArming = Effect.fnUntraced(function* armReview(
  armedOnBuild: boolean
) {
  const built = yield* currentEpochMillis;
  const armedAt = yield* Deferred.make<typeof EpochMillis.Type>();

  const loaded = yield* Ref.make(built);

  const arm = (at: typeof EpochMillis.Type) =>
    Deferred.succeed(armedAt, at).pipe(
      Effect.flatMap((first) => (first ? Ref.set(loaded, at) : Effect.void))
    );

  if (armedOnBuild) {
    yield* arm(built);
  }

  return {
    arm,
    armed: Deferred.isDone(armedAt),
    loadedAt: () => Ref.getUnsafe(loaded),
    sample: Ref.get(loaded),
  };
});

export class ReviewLoadTime extends Context.Service<
  ReviewLoadTime,
  Pick<
    Effect.Success<ReturnType<typeof reviewArming>>,
    "arm" | "armed" | "loadedAt"
  >
>()("directorate/ReviewLoadTime") {}
