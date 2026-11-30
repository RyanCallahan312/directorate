// Retention: seals not written for KEEP_DAYS are removed, unless a live writer holds them.
import { Clock, Effect, FileSystem, Option } from "effect";

import { ignore } from "../platform/error.ts";
import { IO_CONCURRENCY } from "../platform/platform.ts";
import type { SealId } from "../seal/seal-id.ts";
import { ActiveSeal } from "./active-seal.ts";

const KEEP_DAYS = 31;
const KEEP_MS = KEEP_DAYS * 86_400_000;

/** When `path` was last modified, in epoch milliseconds; undefined when it cannot be read. */
const mtimeOf = (fs: FileSystem.FileSystem, path: string) =>
  fs.stat(path).pipe(
    Effect.map((st) => Option.getOrUndefined(st.mtime)?.getTime()),
    Effect.orElseSucceed((): number | undefined => undefined)
  );

/**
 * Pruning of the seal directories `ids` lists; `file(id)` is a seal's directory, and `writeFiles` names the files that
 * mark a write.
 */
export const retentionOf = (
  file: (id: string, ...names: string[]) => string,
  ids: Effect.Effect<SealId[]>,
  writeFiles: readonly string[]
) =>
  Effect.gen(function* retention() {
    const fs = yield* FileSystem.FileSystem;

    /**
     * Removes seals not written for KEEP_DAYS. A review ActiveSeal says has a live writer stays; any other aged one has
     * its age checked again right before it is removed, so a write that made it current first keeps it. ActiveSeal is
     * looked up when the sweep runs, not when Records is built: its provider needs Records, so a Layer dependency would
     * be a cycle. A sweep run without it (a bare Records) relies on the age check alone.
     */
    const gc = Effect.fn("Records.gc")(function* gc() {
      const active = yield* Effect.serviceOption(ActiveSeal);

      /** Whether a live writer holds the seal: asked right before evicting it. */
      const claimed = (id: SealId) =>
        Option.match(active, {
          onNone: () => Effect.succeed(false),
          onSome: (seals) => seals.claimed(id),
        });

      const cutoff = (yield* Clock.currentTimeMillis) - KEEP_MS;
      yield* Effect.forEach(
        yield* ids,
        Effect.fnUntraced(function* prune(id) {
          const seen = yield* mtimeOf(fs, file(id));

          if (!(seen !== undefined && seen < cutoff)) {
            return;
          }

          yield* Effect.gen(function* evict() {
            if (yield* claimed(id)) {
              return yield* Effect.logDebug(
                `[directorate] seal ${id} has a live writer; keeping it`
              );
            }

            // Every write replaces one of these files; one that is absent is as old as the directory.
            const old = yield* Effect.forEach(
              writeFiles,
              (name) =>
                fs.stat(file(id, name)).pipe(
                  Effect.map((info) =>
                    Option.exists(info.mtime, (time) => time.getTime() < cutoff)
                  ),
                  Effect.catchReason("PlatformError", "NotFound", () =>
                    Effect.succeed(true)
                  )
                ),
              { concurrency: IO_CONCURRENCY }
            );

            if (old.every(Boolean)) {
              yield* fs.remove(file(id), { force: true, recursive: true });
            }
          }).pipe(ignore(`evicting aged seal ${id}`, "Warn"));
        }),
        { concurrency: IO_CONCURRENCY, discard: true }
      );
    });

    return { gc };
  });
