import { Context, Effect, Option, Ref } from "effect";

import type { SealId } from "../../seal/seal-id.ts";
import type { Committed } from "./protocol.ts";

export const InnerDoor = Context.Reference<{
  readonly adopt: (committed: Committed) => Effect.Effect<void>;
  readonly holds: (sealId: SealId) => boolean;
}>("directorate/InnerDoor", {
  defaultValue: () => ({ adopt: () => Effect.void, holds: () => false }),
});

export const behindInnerDoor = <E, R>(
  sealId: SealId,
  body: Effect.Effect<void, E, R>
) =>
  Effect.gen(function* inner() {
    const latestCommit = yield* Ref.make(Option.none<Committed>());

    yield* body.pipe(
      Effect.provideService(InnerDoor, {
        adopt: (committed) => Ref.set(latestCommit, Option.some(committed)),
        holds: (id) => id === sealId,
      })
    );

    return Option.getOrUndefined(yield* Ref.get(latestCommit));
  });
