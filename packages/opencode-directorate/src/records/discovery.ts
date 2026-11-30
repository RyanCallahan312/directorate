import { Context, Effect, FileSystem, Option, Schema } from "effect";

import { IO_CONCURRENCY } from "../platform/platform.ts";
import type { Seal } from "../seal/record.ts";
import { isSealId } from "../seal/seal-id.ts";
import type { SealId } from "../seal/seal-id.ts";
import { journalFile } from "./journal.ts";
import type { RecordReads } from "./reads.ts";
import type { RecordFiles } from "./record-files.ts";
import { retentionOf } from "./retention.ts";

/** The files a review keeps by name, beside each generation's patch and snapshot. */
const RecordFileSchema = Schema.Literals([
  "seal.json",
  "ledger.json",
  "report.md",
]);

export const isRecordFile = Schema.is(RecordFileSchema);

// An unsettled journal is already a committed write, but isn't an archive artifact.
const retentionFiles = [...RecordFileSchema.literals, journalFile];

/** Which seals to list: those of one repository, and at most how many. */
const ListFilterSchema = Schema.Struct({
  limit: Schema.optionalKey(Schema.Finite),
  repo: Schema.optionalKey(Schema.String),
});

export const knownReviewIds = (fs: FileSystem.FileSystem, root: string) =>
  fs.readDirectory(root).pipe(
    Effect.orElseSucceed((): string[] => []),
    Effect.map((names) => names.filter(isSealId).toSorted().toReversed())
  );

export const discoveryOf = (
  { file, root }: RecordFiles,
  { find, load }: RecordReads
) =>
  Effect.gen(function* discover() {
    const fs = yield* FileSystem.FileSystem;
    const ids = knownReviewIds(fs, root);
    const { gc } = yield* retentionOf(file, ids, retentionFiles);

    /** Seals in the store, newest first. */
    const list = Effect.fn("Records.list")(function* list(
      opts: typeof ListFilterSchema.Type = {}
    ) {
      const seals = yield* Effect.forEach(yield* ids, find, {
        concurrency: IO_CONCURRENCY,
      });

      const out = seals.filter(
        (seal): seal is Seal =>
          seal !== undefined && (!opts.repo || seal.repo === opts.repo)
      );

      return opts.limit ? out.slice(0, opts.limit) : out;
    });

    /**
     * The open seals in the store `keep` accepts, newest first, read without a word: a missing, damaged, or unreadable seal
     * is skipped quietly (a scan of the whole store meets other instances' records, which are not its to report).
     */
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
