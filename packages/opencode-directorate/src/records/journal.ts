import { Effect, Schema } from "effect";
import type { FileSystem } from "effect";

import { LedgerJson } from "#ledger/entry.ts";
import type { Ledger } from "#ledger/entry.ts";
import { warnUnlessInterrupted } from "#platform/error.ts";
import { damagedAs, RecordDamaged } from "#records/record-errors.ts";
import type { RecordFiles } from "#records/record-files.ts";
import { SealJson } from "#seal/record.ts";
import type { Seal } from "#seal/record.ts";
import type { SealId } from "#seal/seal-id.ts";

export const journalFile = "commit.json";

const PairText = Schema.Struct({ ledger: Schema.String, seal: Schema.String });

export const PendingCommit = Schema.fromJsonString(PairText);
const decodePending = Schema.decodeEffect(PendingCommit);
const encodePending = Schema.encodeEffect(PendingCommit);
const decodeSeal = Schema.decodeEffect(SealJson);

export const verifySealId = (id: SealId, seal: Seal) =>
  seal.id === id
    ? Effect.succeed(seal)
    : Effect.fail(
        new RecordDamaged({
          id,
          what: `Seal ${seal.id} does not match directory ${id}`,
        })
      );

export const readStoredSeal = (id: SealId, text: string) =>
  decodeSeal(text).pipe(
    damagedAs(id, `Seal ${id} is damaged`),
    Effect.flatMap((seal) => verifySealId(id, seal))
  );

export const encodeSeal = (seal: Seal) =>
  Schema.encodeEffect(SealJson)(seal).pipe(Effect.orDie);

export const encodeLedger = (ledger: Ledger) =>
  Schema.encodeEffect(LedgerJson)(ledger).pipe(Effect.orDie);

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

    if (raw === undefined) {
      return yield* Effect.undefined;
    }

    const pair = yield* Journal.read(id, raw);
    const seal = yield* readStoredSeal(id, pair.seal);

    return { pair, seal };
  });

  const applyLedger = (id: SealId, pair: Journal) =>
    writeText(file(id, "ledger.json"), pair.ledger);

  const writeSealText = (id: SealId, text: string) =>
    writeText(file(id, "seal.json"), text);

  const retireJournal = (id: SealId) =>
    fs.remove(file(id, journalFile), { force: true });

  const apply = (id: SealId, pair: Journal) =>
    applyLedger(id, pair).pipe(
      Effect.andThen(writeSealText(id, pair.seal)),
      Effect.andThen(retireJournal(id))
    );

  const applyPendingJournal = (id: SealId) =>
    pending(id).pipe(
      Effect.flatMap((commit) =>
        commit ? apply(id, commit.pair) : Effect.void
      ),
      Effect.uninterruptible
    );

  const afterJournalApplied = <A, E, R>(
    id: SealId,
    write: Effect.Effect<A, E, R>
  ) => applyPendingJournal(id).pipe(Effect.andThen(write));

  const saveBoth = Effect.fn("Records.saveBoth")(function* saveBoth(
    seal: Seal,
    ledger: Ledger
  ) {
    const prepared = yield* Journal.prepare(seal, ledger);
    yield* writeText(file(seal.id, journalFile), yield* prepared.commitText);
    yield* apply(seal.id, prepared).pipe(
      warnUnlessInterrupted(`finishing the pair commit of ${seal.id}`)
    );
  }, Effect.uninterruptible);

  const writeSeal = (seal: Seal) =>
    encodeSeal(seal).pipe(
      Effect.flatMap((text) => writeSealText(seal.id, text))
    );

  const save = (seal: Seal) =>
    encodeSeal(seal).pipe(
      Effect.flatMap((text) =>
        afterJournalApplied(seal.id, writeSealText(seal.id, text))
      )
    );

  const saveLedger = (id: SealId, ledger: Ledger) =>
    encodeLedger(ledger).pipe(
      Effect.flatMap((text) =>
        afterJournalApplied(id, writeText(file(id, "ledger.json"), text))
      )
    );

  return {
    applyPendingJournal,
    pending,
    save,
    saveBoth,
    saveLedger,
    writeSeal,
  };
};
