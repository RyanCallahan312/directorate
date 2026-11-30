import { Context, Effect } from "effect";

import type { Ledger } from "../feature/ledger/entry.ts";
import type { Seal } from "../seal/record.ts";
import type { SealId } from "../seal/seal-id.ts";
import { encodeLedger, encodeSeal } from "./journal.ts";
import type { journalOf } from "./journal.ts";
import type { RecordFiles } from "./record-files.ts";

export const writesOf = (
  { file, writeText }: RecordFiles,
  {
    afterJournalApplied,
    applyPendingJournal,
    saveBoth,
  }: ReturnType<typeof journalOf>
) => {
  const save = (seal: Seal) =>
    encodeSeal(seal).pipe(
      Effect.flatMap((text) =>
        afterJournalApplied(
          seal.id,
          writeText(file(seal.id, "seal.json"), text)
        )
      )
    );

  const saveLedger = (id: SealId, ledger: Ledger) =>
    encodeLedger(ledger).pipe(
      Effect.flatMap((text) =>
        afterJournalApplied(id, writeText(file(id, "ledger.json"), text))
      )
    );

  return { applyPendingJournal, save, saveBoth, saveLedger };
};

export class RecordWrites extends Context.Service<
  RecordWrites,
  ReturnType<typeof writesOf>
>()("directorate/RecordWrites") {}
