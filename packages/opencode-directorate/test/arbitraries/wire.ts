import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";

import { Arbitrary, Schema } from "effect";

import { normalizeSettings } from "../../src/feature/settings/file.ts";
import { toStored } from "../../src/workflow/ship/state.ts";
import { shipHandover, storedArbitraries } from "../arbitraries.ts";
import { inspectPrivate } from "./private.ts";

const src = new URL("../../src/", import.meta.url);

const privateRoots = {
  bindingIntent: ["workflow/review/binding.ts", "IntentJson"],
  exportManifest: ["records/export.ts", "ExportManifest"],
  handover: ["workflow/ship/office.ts", "HandoverText"],
  journal: ["records/repository.ts", "PendingCommit"],
  lease: ["records/lease.ts", "StoredLease"],
} as const;

// The two non-writer uses read data from outside the plugin: a host transcript and `gh pr view`.
const jsonBoundaries = {
  "feature/ledger/entry.ts": 1,
  "feature/settings/file.ts": 1,
  "platform/git.ts": 1,
  "records/export.ts": 2,
  "records/lease.ts": 1,
  "records/repository.ts": 1,
  "seal/record.ts": 1,
  "workflow/review/binding.ts": 1,
  "workflow/ship/office.ts": 1,
  "workflow/ship/storage.ts": 2,
};

export const assertJsonCodecInventory = () => {
  const found = Object.fromEntries(
    globSync("**/*.ts", { cwd: src }).flatMap((file) => {
      const uses = [
        ...readFileSync(new URL(file, src), "utf-8").matchAll(
          /\b(?:Schema\.fromJsonString|storage\.set)\s*\(/gu
        ),
      ].length;

      return uses === 0 ? [] : [[file, uses]];
    })
  );

  assert.deepEqual(found, jsonBoundaries);
};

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
