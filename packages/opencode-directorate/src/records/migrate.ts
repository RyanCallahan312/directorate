import { Effect, FileSystem, Option, Result, Schema } from "effect";

import { IO_CONCURRENCY } from "#platform/platform.ts";
import { knownReviewIds } from "#records/discovery.ts";
import { journalFile, PendingCommit } from "#records/journal.ts";
import { openRecordFiles } from "#records/record-files.ts";
import { migratedMode } from "#review/request.ts";
import type { SealId } from "#seal/seal-id.ts";

/** The stored layout version Records writes; the boot migration brings older roots up to it. */
export const RECORDS_VERSION = 2;

export const migrationStamp = "migrations.json";

const StampSchema = Schema.Struct({ records: Schema.Finite });

const StampJson = Schema.fromJsonString(StampSchema);

const JsonRecordSchema = Schema.Record(Schema.String, Schema.Json);

const parseLegacySeal = Schema.decodeUnknownOption(
  Schema.fromJsonString(JsonRecordSchema)
);

const decodePending = Schema.decodeUnknownOption(PendingCommit);

const encodePending = Schema.encodeSync(PendingCommit);

/** A pre-V2 `seal.json` text with its mode migrated (pretty-printed as Records writes it); None if current. */
export const migrateSealText = (text: string) =>
  parseLegacySeal(text).pipe(
    Option.flatMap((seal) =>
      migratedMode(seal["mode"]).pipe(
        Option.map((mode) => JSON.stringify({ ...seal, mode }, null, 2))
      )
    )
  );

/** A pending pair journal whose sealed text needs migration, rewritten; None if current. */
export const migrateJournalText = (text: string) =>
  decodePending(text).pipe(
    Option.flatMap((pair) =>
      migrateSealText(pair.seal).pipe(
        Option.map((seal) => encodePending({ ...pair, seal }))
      )
    )
  );

/**
 * Migrates every retained review in the state root to the current stored layout, then stamps the
 * root. Idempotent: a stamped root is skipped, and a migrated record is left as it is. Runs from
 * the Station boot duty, under the server lease and before tools are admitted.
 */
export const migrateRecords = Effect.fn("Records.migrate")(
  function* migrateRecords() {
    const fs = yield* FileSystem.FileSystem;
    const { file, readRecord, root, writeText } = yield* openRecordFiles;
    const stampAt = file(migrationStamp);

    if (!(yield* fs.exists(root))) {
      return;
    }

    const stamped = yield* fs.readFileString(stampAt).pipe(
      Effect.flatMap(Schema.decodeEffect(StampJson)),
      Effect.map(({ records }) => records >= RECORDS_VERSION),
      Effect.orElseSucceed(() => false)
    );

    if (stamped) {
      return;
    }

    const rewrite = Effect.fnUntraced(function* rewrite(
      id: SealId,
      name: string,
      migrate: (text: string) => Option.Option<string>
    ) {
      const path = file(id, name);
      const text = yield* readRecord(id, path, `Cannot read ${path}`);
      const migrated = Option.flatMap(Option.fromUndefinedOr(text), migrate);

      if (Option.isSome(migrated)) {
        yield* writeText(path, migrated.value);
      }
    });

    const outcomes = yield* Effect.forEach(
      yield* knownReviewIds(fs, root),
      (id) =>
        Effect.all(
          [
            rewrite(id, journalFile, migrateJournalText),
            rewrite(id, "seal.json", migrateSealText),
          ],
          { concurrency: 1, discard: true }
        ).pipe(
          Effect.tapError((error) =>
            Effect.logWarning(
              `[directorate] could not migrate seal ${id}; the next boot retries it: ${error.message}`
            )
          ),
          Effect.result
        ),
      { concurrency: IO_CONCURRENCY }
    );

    // Invariant: the root is stamped only once every record migrated.
    if (!outcomes.every(Result.isSuccess)) {
      return;
    }

    yield* writeText(
      stampAt,
      yield* Schema.encodeEffect(StampJson)({ records: RECORDS_VERSION })
    );
  }
);
