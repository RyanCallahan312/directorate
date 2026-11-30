import { Effect, Schema } from "effect";
import type { FileSystem } from "effect";

import { LedgerJson } from "../feature/ledger/entry.ts";
import type { Ledger } from "../feature/ledger/entry.ts";
import { recover } from "../platform/error.ts";
import { SealJson } from "../seal/record.ts";
import type { Seal } from "../seal/record.ts";
import type { SealId } from "../seal/seal-id.ts";
import { damagedAs } from "./record-errors.ts";
import type { RecordFiles } from "./record-files.ts";

export const journalFile = "commit.json";

const PairText = Schema.Struct({ ledger: Schema.String, seal: Schema.String });

const PendingCommit = Schema.fromJsonString(PairText);
const decodePending = Schema.decodeEffect(PendingCommit);
const encodePending = Schema.encodeEffect(PendingCommit);

// Encoding validates too: a malformed in-memory seal or ledger is a bug, never a file on disk.
export const encodeSeal = (seal: Seal) =>
  Schema.encodeEffect(SealJson)(seal).pipe(Effect.orDie);

export const encodeLedger = (ledger: Ledger) =>
  Schema.encodeEffect(LedgerJson)(ledger).pipe(Effect.orDie);

/**
 * commit.json: a ledger and seal written together, as the texts their files receive. Written whole, it is the pair's
 * commit point: while it exists, reads take both files from it, and the next write finishes replacing them.
 * Absent when no pair write is in flight.
 */
class Journal extends Schema.Class<Journal, { readonly brand: unique symbol }>(
  "directorate/Journal"
)(PairText) {
  static prepare = Effect.fnUntraced(function* prepare(
    seal: Seal,
    ledger: Ledger
  ) {
    return new Journal({
      ledger: yield* encodeLedger(ledger),
      seal: yield* encodeSeal(seal),
    });
  });

  static read = (id: SealId, text: string) =>
    decodePending(text).pipe(
      damagedAs(id, `The pending commit of ${id} is damaged`),
      Effect.map((pair) => new Journal(pair))
    );

  get commitText() {
    return encodePending(this).pipe(Effect.orDie);
  }
}

export const journalOf = (
  fs: FileSystem.FileSystem,
  { file, readRecord, writeText }: RecordFiles
) => {
  const pending = Effect.fn("Records.pending")(function* pending(id: SealId) {
    const raw = yield* readRecord(
      id,
      file(id, journalFile),
      `Cannot read the pending commit of ${id}`
    );

    return raw === undefined ? undefined : yield* Journal.read(id, raw);
  });

  const applyLedger = (id: SealId, pair: Journal) =>
    writeText(file(id, "ledger.json"), pair.ledger);

  const applySeal = (id: SealId, pair: Journal) =>
    writeText(file(id, "seal.json"), pair.seal);

  const retireJournal = (id: SealId) =>
    fs.remove(file(id, journalFile), { force: true });

  /** Replaces both files with a committed pair, then retires its commit.json. */
  const apply = (id: SealId, pair: Journal) =>
    applyLedger(id, pair).pipe(
      Effect.andThen(applySeal(id, pair)),
      Effect.andThen(retireJournal(id))
    );

  const applyPendingJournal = (id: SealId) =>
    pending(id).pipe(
      Effect.flatMap((pair) => (pair ? apply(id, pair) : Effect.void)),
      Effect.uninterruptible
    );

  const afterJournalApplied = <A, E, R>(
    id: SealId,
    write: Effect.Effect<A, E, R>
  ) => applyPendingJournal(id).pipe(Effect.andThen(write));

  /**
   * The ledger and the seal, committed together: commit.json holds the pair until both files are replaced, so a stop
   * between the two leaves reads on the new pair, never a mixture. Once commit.json is written the pair is saved, so a
   * failed replacement is only logged: the next write finishes it.
   */
  const saveBoth = Effect.fn("Records.saveBoth")(function* saveBoth(
    seal: Seal,
    ledger: Ledger
  ) {
    const prepared = yield* Journal.prepare(seal, ledger);
    yield* writeText(file(seal.id, journalFile), yield* prepared.commitText);
    yield* apply(seal.id, prepared).pipe(
      recover(`finishing the pair commit of ${seal.id}`)
    );
  }, Effect.uninterruptible);

  return { afterJournalApplied, applyPendingJournal, pending, saveBoth };
};
