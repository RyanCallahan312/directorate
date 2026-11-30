import { DateTime, Duration, Effect, FileSystem, Option } from "effect";

import { ignore } from "../platform/error.ts";
import { IO_CONCURRENCY } from "../platform/platform.ts";
import type { SealId } from "../seal/seal-id.ts";
import { ActiveSeal } from "./active-seal.ts";

const reviewRetentionAge = Duration.days(31);

const hasOldMtime = (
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

export const retentionOf = (
  file: (id: string, ...names: string[]) => string,
  ids: Effect.Effect<SealId[]>,
  writeFiles: readonly string[]
) =>
  Effect.gen(function* retention() {
    const fs = yield* FileSystem.FileSystem;

    /** When `path` was last modified, in epoch milliseconds; undefined when it cannot be read. */
    const oldDirectory = (id: SealId, cutoff: DateTime.Utc) =>
      hasOldMtime(fs, file(id), cutoff).pipe(Effect.orElseSucceed(() => false));

    const oldOrMissingWrite = (path: string, cutoff: DateTime.Utc) =>
      hasOldMtime(fs, path, cutoff).pipe(
        Effect.catchReason("PlatformError", "NotFound", () =>
          Effect.succeed(true)
        )
      );

    const removeIfWritesAreOld = Effect.fnUntraced(
      function* removeIfWritesAreOld(id: SealId, cutoff: DateTime.Utc) {
        const old = yield* Effect.forEach(
          writeFiles,
          (name) => oldOrMissingWrite(file(id, name), cutoff),
          { concurrency: IO_CONCURRENCY }
        );

        if (old.every(Boolean)) {
          yield* fs.remove(file(id), { force: true, recursive: true });
        }
      }
    );

    const gc = Effect.fn("Records.gc")(function* gc() {
      const active = yield* Effect.serviceOption(ActiveSeal);

      /** Whether a live writer holds the seal: asked right before evicting it. */
      const hasObservedWriter = (id: SealId) =>
        Option.match(active, {
          onNone: () => Effect.succeed(false),
          onSome: (seals) => seals.claimed(id),
        });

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
            if (yield* hasObservedWriter(id)) {
              return yield* Effect.logDebug(
                `[directorate] seal ${id} has a live writer; keeping it`
              );
            }

            yield* removeIfWritesAreOld(id, cutoff);
          }).pipe(ignore(`evicting aged seal ${id}`, "Warn"));
        }),
        { concurrency: IO_CONCURRENCY, discard: true }
      );
    });

    return { gc };
  });
