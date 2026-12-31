import { DateTime, Duration, Effect, FileSystem, Option } from "effect";

import { ignore } from "#platform/error.ts";
import { IO_CONCURRENCY } from "#platform/platform.ts";
import { ActiveSeal } from "#records/active-seal.ts";
import { recordClaims } from "#records/lease/resource.ts";
import type { SealId } from "#seal/seal-id.ts";

const reviewRetentionAge = Duration.days(31);

const hasMtimeStrictlyBefore = (
  fs: FileSystem.FileSystem,
  path: string,
  cutoff: DateTime.Utc
) =>
  fs
    .stat(path)
    .pipe(
      Effect.map((info) =>
        Option.exists(
          info.mtime,
          (modified) => modified.getTime() < DateTime.toEpochMillis(cutoff)
        )
      )
    );

export const retentionOf = Effect.fnUntraced(function* retentionOf(
  file: (id: string, ...names: string[]) => string,
  ids: Effect.Effect<SealId[]>,
  writeFiles: readonly string[]
) {
  const fs = yield* FileSystem.FileSystem;
  const claims = yield* recordClaims;

  const oldDirectory = (id: SealId, cutoff: DateTime.Utc) =>
    hasMtimeStrictlyBefore(fs, file(id), cutoff).pipe(
      Effect.orElseSucceed(() => false)
    );

  const missingOrBeforeCutoff = (path: string, cutoff: DateTime.Utc) =>
    hasMtimeStrictlyBefore(fs, path, cutoff).pipe(
      Effect.catchReason("PlatformError", "NotFound", () =>
        Effect.succeed(true)
      )
    );

  const removeIfWritesAreOld = Effect.fnUntraced(function* removeIfWritesAreOld(
    id: SealId,
    cutoff: DateTime.Utc
  ) {
    const missingOrStrictlyBefore = yield* Effect.forEach(
      writeFiles,
      (name) => missingOrBeforeCutoff(file(id, name), cutoff),
      { concurrency: IO_CONCURRENCY }
    );

    if (missingOrStrictlyBefore.every(Boolean)) {
      yield* fs.remove(file(id), { force: true, recursive: true });
    }
  });

  const gc = Effect.fn("Records.gc")(function* gc() {
    const active = yield* Effect.serviceOption(ActiveSeal);
    const unclaimed = Effect.succeed(false);

    const cutoff = DateTime.subtractDuration(
      yield* DateTime.now,
      reviewRetentionAge
    );

    yield* Effect.forEach(
      yield* ids,
      Effect.fnUntraced(function* prune(id) {
        if (!(yield* oldDirectory(id, cutoff))) {
          return;
        }

        yield* Effect.gen(function* evict() {
          const claimed = yield* Option.match(active, {
            onNone: () => unclaimed,
            onSome: (seals) => seals.claimed(id),
          });

          if (claimed) {
            return yield* Effect.logDebug(
              `[directorate] seal ${id} has a live writer; keeping it`
            );
          }

          yield* claims.maintain(id, removeIfWritesAreOld(id, cutoff));

          return yield* Effect.undefined;
        }).pipe(ignore(`evicting aged seal ${id}`, "Warn"));
      }),
      { concurrency: IO_CONCURRENCY, discard: true }
    );
  });

  return { gc };
});
