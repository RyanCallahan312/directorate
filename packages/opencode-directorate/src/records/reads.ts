import { Effect, FileSystem, Schema } from "effect";

import { Ledger, LedgerJson } from "../feature/ledger/entry.ts";
import { orWarn } from "../platform/error.ts";
import { SealJson } from "../seal/record.ts";
import type { SealId } from "../seal/seal-id.ts";
import type { journalOf } from "./journal.ts";
import { damagedAs, RecordDamaged, SealNotFound } from "./record-errors.ts";
import type { RecordFiles } from "./record-files.ts";
import { sameVersion, versionOf } from "./version.ts";

const LedgerDemandSchema = Schema.Struct({ required: Schema.Boolean });
const decodeSeal = Schema.decodeEffect(SealJson);
const decodeLedger = Schema.decodeEffect(LedgerJson);
const openAttempts = 3;

export const emptyLedger = Ledger.make({ entries: [], notes: [] });

const readSealOf = (
  { file, readRecord, root }: RecordFiles,
  pending: ReturnType<typeof journalOf>["pending"]
) =>
  Effect.fn("Records.load")(function* load(id: SealId) {
    const committed = yield* pending(id);

    const raw = committed
      ? committed.seal
      : yield* readRecord(id, file(id, "seal.json"), `Cannot read seal ${id}`);

    if (raw === undefined) {
      return yield* new SealNotFound({ id, root });
    }

    return yield* decodeSeal(raw).pipe(damagedAs(id, `Seal ${id} is damaged`));
  });

const readLedgerOf = (
  { file, readRecord }: RecordFiles,
  pending: ReturnType<typeof journalOf>["pending"]
) =>
  Effect.fn("Records.loadLedger")(function* loadLedger(
    id: SealId,
    options?: typeof LedgerDemandSchema.Type
  ) {
    const committed = yield* pending(id);

    const raw = committed
      ? committed.ledger
      : yield* readRecord(
          id,
          file(id, "ledger.json"),
          `Cannot read ledger for ${id}`
        );

    if (raw === undefined) {
      return options?.required
        ? yield* new RecordDamaged({
            id,
            what: `The ledger for ${id} is missing.`,
          })
        : emptyLedger;
    }

    return yield* decodeLedger(raw).pipe(
      damagedAs(
        id,
        `Ledger for ${id} is damaged; refusing to treat it as empty`
      )
    );
  });

export const readsOf = (
  files: RecordFiles,
  { pending }: ReturnType<typeof journalOf>
) =>
  Effect.gen(function* reads() {
    const fs = yield* FileSystem.FileSystem;
    const version = versionOf(fs, files.file);
    const load = readSealOf(files, pending);
    const loadLedger = readLedgerOf(files, pending);

    /** The seal, or undefined when there is none; a damaged one is logged as a warning and reads as none. */
    const find = Effect.fn("Records.find")(function* find(id: SealId) {
      return yield* load(id).pipe(
        Effect.catchTag("SealNotFound", () => Effect.undefined),
        orWarn(`Skipping seal ${id}`)
      );
    });

    const attemptOpen = Effect.fnUntraced(function* attemptOpen(id: SealId) {
      const before = yield* version(id);
      const seal = yield* load(id);
      const ledger = yield* loadLedger(id);
      const after = yield* version(id);

      return {
        ledger,
        seal,
        unchanged: sameVersion(before, after),
        version: after,
      };
    });

    /**
     * One consistent read of a review: its seal, its ledger (read eagerly; a missing ledger is an empty dossier, as the
     * door reads it), and the store version both came from. An unsettled pair is taken from commit.json, as every read
     * takes it. The version is taken before and after the read, and the read is retried when a write landed between them.
     */
    const open = Effect.fn("Records.open")(function* open(id: SealId) {
      const {
        ledger,
        seal,
        version: after,
      } = yield* attemptOpen(id).pipe(
        Effect.repeat({
          times: openAttempts - 1,
          until: ({ unchanged }) => unchanged,
        })
      );

      return { ledger, seal, version: after };
    });

    return { find, load, loadLedger, open, version };
  });

export type RecordReads = Effect.Success<ReturnType<typeof readsOf>>;
