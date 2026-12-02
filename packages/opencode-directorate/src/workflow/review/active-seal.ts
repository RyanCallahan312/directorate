import { Effect, Option } from "effect";
import type { Scope } from "effect";

import { reviewClaim } from "../../platform/platform.ts";
import type { WriterClaims } from "../../platform/platform.ts";
import { ActiveSeal, SealUnavailable } from "../../records/records.ts";
import type { RecordWrites } from "../../records/records.ts";
import type { SealId } from "../../seal/seal-id.ts";
import type { sessionsBase } from "../../seal/seal.ts";
import { finished } from "./door.ts";
import type { submitReviewCommand } from "./door.ts";

const unavailable = (seal: SealId, message: string) =>
  new SealUnavailable({ message, seal });

export const reviewActiveSeal = (
  base: Pick<
    Effect.Success<typeof sessionsBase>,
    "active" | "directory" | "hintedSeals"
  >,
  claims: Pick<WriterClaims["Service"], "holderOf">,
  recordWrites: Pick<RecordWrites["Service"], "applyPendingJournal">,
  command: ReturnType<typeof submitReviewCommand>,
  localWriter: (sealId: SealId) => Effect.Effect<Option.Option<boolean>>
) => {
  const quiesced = <A, E, R>(sealId: SealId, body: Effect.Effect<A, E, R>) =>
    Effect.gen(function* quiesce() {
      const caller = yield* Effect.context<Exclude<R, Scope.Scope>>();

      const held = yield* command(sealId, false, (guard) =>
        guard(
          Effect.exit(
            recordWrites.applyPendingJournal(sealId).pipe(
              Effect.mapError(({ message }) => unavailable(sealId, message)),
              Effect.andThen(Effect.provideContext(Effect.scoped(body), caller))
            )
          )
        ).pipe(
          Effect.map((exit) =>
            finished(exit, Option.isSome(exit) ? "unchanged" : "cancelled")
          )
        )
      ).pipe(Effect.mapError(({ message }) => unavailable(sealId, message)));

      return yield* Option.match(held, {
        onNone: () => Effect.interrupt,
        onSome: (exit) => exit,
      });
    });

  const claimed = (sealId: SealId) =>
    Effect.all([
      claims.holderOf(reviewClaim(sealId)),
      localWriter(sealId),
      base.hintedSeals,
    ]).pipe(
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
