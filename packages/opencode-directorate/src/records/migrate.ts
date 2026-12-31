import { Effect, FileSystem, Option, Result, Schema } from "effect";

import { IO_CONCURRENCY } from "#platform/platform.ts";
import { parseJsonObject } from "#platform/stored.ts";
import { reviewIds } from "#records/discovery.ts";
import { journalFile, PendingCommit } from "#records/journal.ts";
import { recordClaims } from "#records/lease/resource.ts";
import { RecordDamaged } from "#records/record-errors.ts";
import { openRecordFiles } from "#records/record-files.ts";
import { migratedMode, ModeSchema } from "#review/request.ts";
import type { SealId } from "#seal/seal-id.ts";

/** The stored layout version Records writes; the boot migration brings older roots up to it. */
const RECORDS_VERSION = 2;

export const migrationStamp = "migrations.json";

const StampSchema = Schema.Struct({ records: Schema.Finite });

const encodeLegacyMode = Schema.encodeSync(
  Schema.fromJsonString(Schema.Unknown)
);

const encodeMigratedSeal = Schema.encodeSync(
  Schema.fromJsonString(Schema.Unknown, { space: 2 })
);

const StampJson = Schema.fromJsonString(StampSchema);

const decodePending = Schema.decodeUnknownOption(PendingCommit);

const encodePending = Schema.encodeSync(PendingCommit);

const isMode = Schema.is(ModeSchema);

/**
 * How the boot migration classifies a stored text: Some rewritten text for a legacy record, None for
 * a current one, and a failure naming why it is neither.
 */
type Migration = Result.Result<Option.Option<string>, string>;

const sealMigration = (text: string): Migration =>
  Option.match(parseJsonObject(text), {
    onNone: () => Result.fail("not a JSON object"),
    onSome: (seal) =>
      Option.match(migratedMode(seal["mode"]), {
        onNone: () =>
          isMode(seal["mode"])
            ? Result.succeed(Option.none())
            : Result.fail(
                seal["mode"] === undefined
                  ? "missing mode"
                  : `unknown mode ${encodeLegacyMode(seal["mode"])}`
              ),
        onSome: (mode) =>
          Result.succeed(Option.some(encodeMigratedSeal({ ...seal, mode }))),
      }),
  });

const journalMigration = (text: string): Migration =>
  Option.match(decodePending(text), {
    onNone: () => Result.fail("not a seal and ledger pair"),
    onSome: (pair) =>
      Result.map(
        sealMigration(pair.seal),
        Option.map((seal) => encodePending({ ...pair, seal }))
      ),
  });

/** A pre-V2 `seal.json` text with its mode migrated (pretty-printed as Records writes it); None otherwise. */
export const migrateSealText = (text: string) =>
  Option.flatten(Result.getSuccess(sealMigration(text)));

/**
 * Migrates every retained review in the state root to the current stored layout, then stamps the
 * root. Idempotent: a stamped root is skipped, and a migrated record is left as it is. Runs from
 * the Station boot duty, under the boot permit and before tools are admitted.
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

    /**
     * Rewrites one stored text if it is legacy; false when it is absent. An authoritative text that
     * is neither legacy nor current fails, so the root stays unstamped.
     */
    const rewrite = Effect.fnUntraced(function* rewrite(
      id: SealId,
      name: string,
      migration: (text: string) => Migration,
      authoritative: boolean
    ) {
      const path = file(id, name);
      const text = yield* readRecord(id, path, `Cannot read ${path}`);

      if (text === undefined) {
        return false;
      }

      const outcome = migration(text);

      if (Result.isFailure(outcome)) {
        return authoritative
          ? yield* new RecordDamaged({
              detail: outcome.failure,
              id,
              what: `Cannot classify ${path}`,
            })
          : true;
      }

      if (Option.isSome(outcome.success)) {
        yield* writeText(path, outcome.success.value);
      }

      return true;
    });

    // Why: a pending journal is authoritative over seal.json, so it is migrated first, and seal.json
    // must classify only when no journal stands over it.
    const migrateReview = Effect.fnUntraced(function* migrateReview(
      id: SealId
    ) {
      const pending = yield* rewrite(id, journalFile, journalMigration, true);
      yield* rewrite(id, "seal.json", sealMigration, !pending);
    });

    const ids = yield* reviewIds(fs, root).pipe(
      Effect.tapError((error) =>
        Effect.logWarning(
          `[directorate] could not list the reviews under ${root}; the next boot retries the migration: ${error.message}`
        )
      ),
      Effect.option
    );

    if (Option.isNone(ids)) {
      return;
    }

    const claims = yield* recordClaims;

    const outcomes = yield* Effect.forEach(
      ids.value,
      (id) =>
        claims.maintain(id, migrateReview(id)).pipe(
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
    if (
      !outcomes.every((result) => Result.isSuccess(result) && result.success)
    ) {
      return;
    }

    yield* writeText(
      stampAt,
      yield* Schema.encodeEffect(StampJson)({ records: RECORDS_VERSION })
    );
  }
);
