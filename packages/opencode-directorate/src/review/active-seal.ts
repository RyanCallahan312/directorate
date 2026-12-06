import { Effect, Option } from "effect";
import type { Scope } from "effect";

import { reviewClaim } from "#platform/platform.ts";
import type { WriterClaims } from "#platform/platform.ts";
import { ActiveSeal, SealUnavailable } from "#records/records.ts";
import type { Records } from "#records/records.ts";
import { finished } from "#review/door.ts";
import type { submitReviewCommand } from "#review/door.ts";
import type { SealId } from "#seal/seal-id.ts";
import type { sessionsBase } from "#seal/seal.ts";

const unavailable = (seal: SealId, message: string) =>
  new SealUnavailable({ message, seal });

export const reviewActiveSeal = (
  base: Pick<
    Effect.Success<typeof sessionsBase>,
    "active" | "directory" | "hintedSeals"
  >,
  claims: Pick<WriterClaims["Service"], "holderOf">,
  records: Pick<Records["Service"], "settle">,
  command: ReturnType<typeof submitReviewCommand>,
  localWriter: (sealId: SealId) => Effect.Effect<Option.Option<boolean>>
) => {
  const quiesced = <A, E, R>(sealId: SealId, body: Effect.Effect<A, E, R>) =>
    Effect.gen(function* quiesce() {
      const caller = yield* Effect.context<Exclude<R, Scope.Scope>>();

      const held = yield* command(sealId, (guard) =>
        guard(
          Effect.exit(
            records.settle(sealId).pipe(
              Effect.mapError(({ message }) => unavailable(sealId, message)),
              Effect.andThen(Effect.provideContext(Effect.scoped(body), caller))
            )
          )
        ).pipe(Effect.map((exit) => finished(exit)))
      ).pipe(Effect.mapError(({ message }) => unavailable(sealId, message)));

      return yield* Option.match(held, {
        onNone: () => Effect.interrupt,
        onSome: (exit) => exit,
      });
    });

  const claimed = (sealId: SealId) =>
    Effect.all(
      [
        claims.holderOf(reviewClaim(sealId)),
        localWriter(sealId),
        base.hintedSeals,
      ],
      { concurrency: 1 }
    ).pipe(
      Effect.map(
        ([holder, local, bound]) =>
          holder !== undefined || Option.isSome(local) || bound.has(sealId)
      )
    );

  return ActiveSeal.of({
    active: base.active,
    claimed,
    directory: base.directory,
    quiesced,
  });
};
