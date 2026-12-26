import assert from "node:assert/strict";

import { Option, Schema } from "effect";

import { LedgerJson } from "../../src/ledger/entry.ts";
import { migrateSealText } from "../../src/records/migrate.ts";
import { SealJson } from "../../src/seal/record.ts";
import { profileSettings, SettingsJson } from "../../src/settings/file.ts";
import { migrateSettingsText } from "../../src/settings/migrate.ts";
import * as Scratch from "../scratch.ts";
import { archiveEntries } from "./archive.ts";
import { fixture } from "./cases.ts";
import { exportArchive } from "./export.ts";

const STRICT = { onExcessProperty: "error" } as const;

/** A released input's value with the literal V2 mode: its expected migration, independent of the migrator. */
const withMode = (name: string, mode: string) => ({
  ...Schema.decodeSync(
    Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))
  )(fixture(name)),
  mode,
});

// Records writes a migrated seal pretty-printed, as it writes every seal.
const migratedSeal = JSON.stringify(
  withMode("seal.json", "deep-audit"),
  null,
  2
);

/** Replaces the downgrade promise: V2 modes are a one-way, idempotent migration of every released input. */
export const verifyOneWayMigration = () => {
  assert.deepEqual(
    migrateSealText(fixture("seal.json")),
    Option.some(migratedSeal)
  );
  assert.deepEqual(
    migrateSealText(migratedSeal),
    Option.none(),
    "seal migration is idempotent"
  );
  Schema.decodeSync(SealJson)(migratedSeal);
  assert.deepEqual(migrateSealText(fixture("ledger.json")), Option.none());
  Schema.decodeSync(LedgerJson)(fixture("ledger.json"));

  const settings = [
    ["directorate.json", JSON.parse(fixture("directorate.expected.json"))],
    [
      "directorate.sparse.json",
      withMode("directorate.sparse.json", "deep-audit"),
    ],
  ] as const;

  for (const [name, expected] of settings) {
    const migrated = Option.getOrThrow(migrateSettingsText(fixture(name)));
    assert.deepEqual(JSON.parse(migrated), expected, name);
    assert.deepEqual(migrateSettingsText(migrated), Option.none(), name);
    Schema.decodeSync(SettingsJson)(migrated, STRICT);
  }

  const upgraded = profileSettings(
    Schema.decodeSync(SettingsJson)(
      fixture("directorate.expected.json"),
      STRICT
    )
  );

  assert.equal(upgraded.default_profile, "standard");
  assert.deepEqual(upgraded.profiles?.["standard"], {
    description:
      "Routine pull requests and pre-merge reviews. Check for regressions, missing tests and design issues.",
    policy: "standard",
    default_scope: "local",
    scopes: {},
    budget_minutes: 25,
    panel: {
      enabled: true,
      models: [
        { model: "openai/gpt-6.2-sol", variant: "high" },
        { model: "claude-agent/opus" },
      ],
      budget_minutes: 25,
    },
    recheck_budget_minutes: 10,
    lenses: { disabled: ["ux", "docs"] },
  });
  assert.equal(upgraded.profiles?.["deep-audit"]?.budget_minutes, 90);
  assert.equal(upgraded.profiles?.["iterate"]?.budget_minutes, 10);
  assert.deepEqual(profileSettings(upgraded), upgraded);

  assert.deepEqual(
    migrateSettingsText(fixture("directorate.empty-sections.json")),
    Option.none()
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

  assert.equal(entries.get("seal/seal.json"), migratedSeal);
  assert.equal(entries.get("seal/ledger.json"), fixture("ledger.json"));
  assert.equal(entries.get("seal/snapshot.g2/empty/"), "");
  assert.ok(entries.has("manifest.json"));
  assert.ok(
    !entries.has("seal/diff.g3.patch"),
    "uncommitted generation must not be exported"
  );
};
