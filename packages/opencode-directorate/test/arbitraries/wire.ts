import { Arbitrary, Schema } from "effect";

import { normalizeSettings } from "../../src/feature/settings/file.ts";
import { toStored } from "../../src/workflow/ship/state.ts";
import { shipHandover, storedArbitraries } from "../arbitraries.ts";
import { inspectPrivate } from "./private.ts";

export { assertJsonCodecInventory } from "./boundaries.ts";

const src = new URL("../../src/", import.meta.url);

const privateRoots = {
  bindingIntent: ["workflow/review/binding/intent.ts", "IntentJson"],
  exportManifest: ["records/export.ts", "ExportManifest"],
  handover: ["workflow/ship/office/writers.ts", "WriterHandoverText"],
  journal: ["records/journal.ts", "PendingCommit"],
  lease: ["records/lease/file.ts", "StoredLease"],
} as const;

const privateCodec = async (key: keyof typeof privateRoots) => {
  const [file, declaration] = privateRoots[key];

  const value = await inspectPrivate(
    new URL(file, src),
    declaration,
    Schema.isSchema
  );

  // These stored codecs are synchronous and service-free. A new dependency fails at the real encode/decode.
  return Schema.make<Schema.Codec<unknown, unknown>>(value.ast);
};

export const wireRoots = async () => {
  const { attachIntent, bindingIntent, ledger, seal, settings, ship } =
    storedArbitraries;

  const handover = await privateCodec("handover");
  const lease = await privateCodec("lease");
  const journal = await privateCodec("journal");
  const exportManifest = await privateCodec("exportManifest");
  const journalFromText = Schema.decodeUnknownSync(journal);
  const encodeSeal = Schema.encodeSync(seal.schema);
  const encodeLedger = Schema.encodeSync(ledger.schema);

  return {
    attachIntent,
    bindingIntent: {
      ...bindingIntent,
      schema: await privateCodec("bindingIntent"),
    },
    exportManifest: {
      arbitrary: Arbitrary.schema(exportManifest),
      schema: exportManifest,
    },
    handover: { arbitrary: shipHandover, schema: handover },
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
      schema: journal,
    },
    lease: { arbitrary: Arbitrary.schema(lease), schema: lease },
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
