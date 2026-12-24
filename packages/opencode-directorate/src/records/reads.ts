import { Effect, Schema } from "effect";
import type { FileSystem } from "effect";

import { Ledger, LedgerJson } from "#ledger/entry.ts";
import { orWarn } from "#platform/error.ts";
import { readStoredSeal } from "#records/journal.ts";
import type { journalOf } from "#records/journal.ts";
import {
  damagedAs,
  RecordChanged,
  RecordDamaged,
  SealNotFound,
} from "#records/record-errors.ts";
import type { RecordFiles } from "#records/record-files.ts";
import { sameVersion, versionOf } from "#records/version.ts";
import type { SealId } from "#seal/seal-id.ts";

const LedgerDemandSchema = Schema.Struct({ required: Schema.Boolean });
const decodeLedger = Schema.decodeEffect(LedgerJson);
const openAttempts = 3;

export const emptyLedger = Ledger.make({ entries: [], notes: [] });

const readSealOf = ({ file, readRecord, root }: RecordFiles) =>
  Effect.fnUntraced(function* readSeal(id: SealId) {
    const raw = yield* readRecord(
      id,
      file(id, "seal.json"),
      `Cannot read seal ${id}`
    );

    if (raw === undefined) {
      return yield* new SealNotFound({ id, root });
    }

    return yield* readStoredSeal(id, raw);
  });

const readLedgerOf = ({ file, readRecord }: RecordFiles) =>
  Effect.fnUntraced(function* readLedger(
    id: SealId,
    options?: typeof LedgerDemandSchema.Type
  ) {
    const raw = yield* readRecord(
      id,
      file(id, "ledger.json"),
      `Cannot read ledger for ${id}`
    );

    if (raw === undefined) {
      return options?.required === true
        ? yield* new RecordDamaged({
            id,
            what: `The ledger for ${id} is missing.`,
          })
        : emptyLedger;
    }

    return yield* readStoredLedger(id, raw);
  });

const readStoredLedger = (id: SealId, text: string) =>
  decodeLedger(text).pipe(
    damagedAs(id, `Ledger for ${id} is damaged; refusing to treat it as empty`)
  );

export const readsOf = (
  fs: FileSystem.FileSystem,
  files: RecordFiles,
  { pending }: ReturnType<typeof journalOf>
) => {
  const version = versionOf(fs, files.file);
  const readSeal = readSealOf(files);
  const readLedger = readLedgerOf(files);

  const load = Effect.fn("Records.load")(function* load(id: SealId) {
    const commit = yield* pending(id);

    return commit ? commit.seal : yield* readSeal(id);
  });

  const loadLedger = Effect.fn("Records.loadLedger")(function* loadLedger(
    id: SealId,
    options?: typeof LedgerDemandSchema.Type
  ) {
    const commit = yield* pending(id);

    return commit
      ? yield* readStoredLedger(id, commit.pair.ledger)
      : yield* readLedger(id, options);
  });

  const find = Effect.fn("Records.find")(function* find(id: SealId) {
    return yield* load(id).pipe(
      Effect.catchTag("SealNotFound", () => Effect.undefined),
      orWarn(`Skipping seal ${id}`)
    );
  });

  const attemptOpen = Effect.fnUntraced(function* attemptOpen(id: SealId) {
    const before = yield* version(id);
    const commit = yield* pending(id);
    const seal = commit ? commit.seal : yield* readSeal(id);

    const ledger = commit
      ? yield* readStoredLedger(id, commit.pair.ledger)
      : yield* readLedger(id);

    const after = yield* version(id);

    return {
      ledger,
      seal,
      unchanged: sameVersion(before, after),
      version: after,
    };
  });

  const open = Effect.fn("Records.open")(function* open(id: SealId) {
    const opened = yield* attemptOpen(id).pipe(
      Effect.repeat({
        times: openAttempts - 1,
        until: ({ unchanged }) => unchanged,
      })
    );

    if (!opened.unchanged) {
      return yield* new RecordChanged({ attempts: openAttempts, id });
    }

    return {
      ledger: opened.ledger,
      seal: opened.seal,
      version: opened.version,
    };
  });

  return { find, load, loadLedger, open, version };
};

export type RecordReads = ReturnType<typeof readsOf>;
