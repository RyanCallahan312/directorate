import { Context, Effect, FileSystem, Option, Schema } from "effect";

import { ignore } from "#platform/error.ts";
import { IO_CONCURRENCY } from "#platform/platform.ts";
import { journalFile } from "#records/journal.ts";
import type { RecordReads } from "#records/reads.ts";
import type { RecordFiles } from "#records/record-files.ts";
import { retentionOf } from "#records/retention.ts";
import type { Seal } from "#seal/record.ts";
import { isSealId } from "#seal/seal-id.ts";
import type { SealId } from "#seal/seal-id.ts";

const RecordFileSchema = Schema.Literals([
  "seal.json",
  "ledger.json",
  "report.md",
]);

export const isRecordFile = Schema.is(RecordFileSchema);

const retentionFiles = [...RecordFileSchema.literals, journalFile];

const ListFilterSchema = Schema.Struct({
  limit: Schema.optionalKey(Schema.Finite),
  repo: Schema.optionalKey(Schema.String),
});

/** Every review id under the state root, newest first; fails when the root cannot be listed. */
export const reviewIds = (fs: FileSystem.FileSystem, root: string) =>
  fs
    .readDirectory(root)
    .pipe(
      Effect.map((names) => names.filter(isSealId).toSorted().toReversed())
    );

/** Best effort for listing and retention: a root that cannot be listed has no reviews. */
const knownReviewIds = (fs: FileSystem.FileSystem, root: string) =>
  reviewIds(fs, root).pipe(Effect.orElseSucceed((): SealId[] => []));

export const discoveryOf = Effect.fnUntraced(function* discoveryOf(
  { file, root }: RecordFiles,
  { find, load }: RecordReads
) {
  const fs = yield* FileSystem.FileSystem;
  const ids = knownReviewIds(fs, root);
  const { gc } = yield* retentionOf(file, ids, retentionFiles);

  const list = Effect.fn("Records.list")(function* list(
    opts: typeof ListFilterSchema.Type = {}
  ) {
    const seals = yield* Effect.forEach(yield* ids, find, {
      concurrency: IO_CONCURRENCY,
    });

    const out = seals.filter(
      (seal): seal is Seal =>
        seal !== undefined &&
        (!(opts.repo !== undefined && opts.repo !== "") ||
          seal.repo === opts.repo)
    );

    return (opts.limit ?? 0) === 0 ? out : out.slice(0, opts.limit);
  });

  const openSeals = Effect.fn("Records.openSeals")(function* openSeals(
    keep: (seal: Seal) => boolean
  ) {
    const seals = yield* Effect.forEach(
      yield* ids,
      (id) => load(id).pipe(Effect.option),
      { concurrency: IO_CONCURRENCY }
    );

    return seals.flatMap((found) =>
      Option.match(found, {
        onNone: () => [],
        onSome: (seal) => (!seal.reportedAt && keep(seal) ? [seal] : []),
      })
    );
  });

  const listWithout = Effect.fn("Records.listWithout")(function* listWithout(
    skip: ReadonlySet<SealId>
  ) {
    const seals = yield* Effect.forEach(
      (yield* ids).filter((id) => !skip.has(id)),
      find,
      { concurrency: IO_CONCURRENCY }
    );

    return seals.filter((seal): seal is Seal => seal !== undefined);
  });

  return { gc, list, listWithout, openSeals };
});

export class RecordDiscovery extends Context.Service<
  RecordDiscovery,
  Effect.Success<ReturnType<typeof discoveryOf>>
>()("directorate/RecordDiscovery") {}

export const gcAtBoot = (store: RecordDiscovery["Service"]) =>
  store.gc().pipe(ignore("old seal cleanup failed", "Warn"));
