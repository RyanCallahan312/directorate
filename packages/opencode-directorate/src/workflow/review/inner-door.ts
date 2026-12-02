import { Context, Effect, Option, Ref } from "effect";

import type { SealId } from "../../seal/seal-id.ts";
import type { Committed } from "./protocol.ts";

export const InnerDoor = Context.Reference<{
  readonly recordCommit: (committed: Committed) => Effect.Effect<void>;
  readonly holds: (sealId: SealId) => boolean;
}>("directorate/InnerDoor", {
  defaultValue: () => ({ holds: () => false, recordCommit: () => Effect.void }),
});

export const behindInnerDoor = <E, R>(
  sealId: SealId,
  body: Effect.Effect<void, E, R>
) =>
  Effect.gen(function* inner() {
    const latestCommit = yield* Ref.make(Option.none<Committed>());

    yield* body.pipe(
      Effect.provideService(InnerDoor, {
        holds: (id) => id === sealId,
        recordCommit: (committed) =>
          Ref.set(latestCommit, Option.some(committed)),
      })
    );

    return Option.getOrUndefined(yield* Ref.get(latestCommit));
  });
