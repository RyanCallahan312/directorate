import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { Arbitrary, Schema } from "effect";

import { normalizeSettings } from "../../src/feature/settings/file.ts";
import { toStored } from "../../src/workflow/ship/state.ts";
import { shipHandover, storedArbitraries } from "../arbitraries.ts";
import {
  inspectPrivate,
  privateCodecNames,
  privateDeclarationsIn,
} from "./private.ts";

const src = new URL("../../src/", import.meta.url);

const findPrivateRoots = async () => {
  const roots = new Map<string, URL>();

  const files = new Bun.Glob("**/*.{ts,mts,cts,tsx}").scan({
    cwd: fileURLToPath(src),
  });

  for await (const file of files) {
    const module = new URL(file, src);
    const declarations = privateDeclarationsIn(await Bun.file(module).text());

    for (const declaration of declarations) {
      assert.ok(
        !roots.has(declaration),
        `Multiple declarations of ${declaration}`
      );
      roots.set(declaration, module);
    }
  }

  return roots;
};

export const wireRoots = async () => {
  const { attachIntent, bindingIntent, ledger, seal, settings, ship } =
    storedArbitraries;

  const privateRoots = await findPrivateRoots();

  const privateCodec = async (key: keyof typeof privateCodecNames) => {
    const declaration = privateCodecNames[key];
    const module = privateRoots.get(declaration);
    assert.ok(module, `Missing declaration of ${declaration}`);

    const value = await inspectPrivate(module, declaration, Schema.isSchema);

    // The stored codecs are synchronous and service-free.
    return Schema.make<Schema.Codec<unknown, unknown>>(value.ast);
  };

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
