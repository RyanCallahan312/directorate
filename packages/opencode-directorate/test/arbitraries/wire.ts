import { Arbitrary, Schema } from "effect";

import { normalizeSettings } from "../../src/feature/settings/file.ts";
import { ExportManifest } from "../../src/records/export.ts";
import { PendingCommit } from "../../src/records/journal.ts";
import { StoredLease } from "../../src/records/lease/file.ts";
import { IntentJson } from "../../src/workflow/review/binding/intent.ts";
import { WriterHandoverText } from "../../src/workflow/ship/office/writers.ts";
import { toStored } from "../../src/workflow/ship/state.ts";
import { shipHandover, storedArbitraries } from "../arbitraries.ts";

export const wireRoots = () => {
  const { attachIntent, bindingIntent, ledger, seal, settings, ship } =
    storedArbitraries;

  const journalFromText = Schema.decodeUnknownSync(PendingCommit);
  const encodeSeal = Schema.encodeSync(seal.schema);
  const encodeLedger = Schema.encodeSync(ledger.schema);

  return {
    attachIntent,
    bindingIntent: {
      ...bindingIntent,
      schema: IntentJson,
    },
    exportManifest: {
      arbitrary: Arbitrary.schema(ExportManifest),
      schema: ExportManifest,
    },
    handover: { arbitrary: shipHandover, schema: WriterHandoverText },
    journal: {
      arbitrary: Arbitrary.all({
        ledger: ledger.arbitrary,
        seal: seal.arbitrary,
      }).pipe(
        Arbitrary.map((pair) =>
          journalFromText(
            JSON.stringify({
              ledger: encodeLedger(pair.ledger),
              seal: encodeSeal(pair.seal),
            })
          )
        )
      ),
      schema: PendingCommit,
    },
    lease: { arbitrary: Arbitrary.schema(StoredLease), schema: StoredLease },
    ledger,
    seal,
    settings: {
      arbitrary: settings.arbitrary.pipe(Arbitrary.map(normalizeSettings)),
      schema: settings.schema,
    },
    ship,
  };
};

export const shipWriter = (value: typeof storedArbitraries.ship.schema.Type) =>
  JSON.stringify(toStored(value));
