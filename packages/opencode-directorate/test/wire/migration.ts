import assert from "node:assert/strict";

import { Option, Schema } from "effect";

import { LedgerJson } from "../../src/ledger/entry.ts";
import { migrateSealText } from "../../src/records/migrate.ts";
import { SealJson } from "../../src/seal/record.ts";
import { SettingsJson } from "../../src/settings/file.ts";
import { migrateSettingsText } from "../../src/settings/migrate.ts";
import * as Scratch from "../scratch.ts";
import { archiveEntries } from "./archive.ts";
import { fixture } from "./cases.ts";
import { exportArchive } from "./export.ts";

const STRICT = { onExcessProperty: "error" } as const;

/** Replaces the downgrade promise: V2 modes are a one-way, idempotent migration of every released input. */
export const verifyOneWayMigration = () => {
  const seal = Option.getOrThrow(migrateSealText(fixture("seal.json")));
  assert.ok(
    Option.isNone(migrateSealText(seal)),
    "seal migration is idempotent"
  );
  Schema.decodeSync(SealJson)(seal);
  assert.ok(Option.isNone(migrateSealText(fixture("ledger.json"))));
  Schema.decodeSync(LedgerJson)(fixture("ledger.json"));

  for (const name of ["directorate.json", "directorate.sparse.json"]) {
    const settings = Option.getOrThrow(migrateSettingsText(fixture(name)));
    assert.ok(Option.isNone(migrateSettingsText(settings)), name);
    Schema.decodeSync(SettingsJson)(settings, STRICT);
  }

  assert.ok(
    Option.isNone(
      migrateSettingsText(fixture("directorate.empty-sections.json"))
    )
  );
};

/** Replaces the byte-equal export promise: a released review exports, complete, as its migrated record. */
export const verifyMigratedExport = async () => {
  const root = Scratch.makeTestDir("wire-migrated-export-");
  const seal = fixture("seal.json");

  const { file, message } = await exportArchive({
    ledger: fixture("ledger.json"),
    op: "archive",
    root,
    seal,
  });

  assert.match(message, /Some review data was unavailable/u);

  const archived = await archiveEntries(file);

  const entries = new Map(
    archived.map(({ bytes, path }) => [
      path,
      Buffer.from(bytes, "base64").toString("utf-8"),
    ])
  );

  assert.equal(
    entries.get("seal/seal.json"),
    Option.getOrThrow(migrateSealText(seal))
  );
  assert.equal(entries.get("seal/ledger.json"), fixture("ledger.json"));
  assert.equal(entries.get("seal/snapshot.g2/empty/"), "");
  assert.ok(entries.has("manifest.json"));
  assert.ok(
    !entries.has("seal/diff.g3.patch"),
    "uncommitted generation must not be exported"
  );
};
