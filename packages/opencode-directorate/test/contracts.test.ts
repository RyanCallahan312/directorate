import { test } from "bun:test";
// Stored records outlive their writers. Preserve the JSON value, not indentation or object key order.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { Option, Schema, SchemaAST } from "effect";

// ---------- Stored codecs under test ----------
// Moving a codec updates only these import paths; nothing below depends on where the schemas live.
import { LedgerJson } from "../src/ledger/entry.ts";
import { migrateSealText } from "../src/records/migrate.ts";
import {
  directiveMarker,
  directiveMarkers,
  filedDirectiveReply,
  withDirectives,
} from "../src/report/relay-marker.ts";
import { SealJson } from "../src/seal/record.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import {
  normalizeSettings,
  SETTINGS_VERSION,
  SettingsJson,
} from "../src/settings/file.ts";
import { migrateSettingsText } from "../src/settings/migrate.ts";

// ---------- end stored codecs ----------

const read = (name: string) =>
  readFileSync(new URL(`stored/${name}`, import.meta.url), "utf-8");

/** What each contract's reader and writer do to stored text, end to end. */
// Records migrates a legacy seal at boot (src/records/migrate.ts) before any read.
const sealRoundTrip = (text: string) =>
  Schema.encodeSync(SealJson)(
    Schema.decodeSync(SealJson)(
      Option.getOrElse(migrateSealText(text), () => text)
    )
  );

const ledgerRoundTrip = (text: string) =>
  Schema.encodeSync(LedgerJson)(Schema.decodeSync(LedgerJson)(text));

// src/settings/store.ts migrates legacy keys, reads with excess keys rejected, normalizes before writing, and ends the file with a newline.
const settingsRoundTrip = (text: string) =>
  `${Schema.encodeSync(SettingsJson)(
    normalizeSettings(
      Schema.decodeSync(SettingsJson)(
        Option.getOrElse(migrateSettingsText(text), () => text),
        { onExcessProperty: "error" }
      )
    )
  )}\n`;

const parseJson = Schema.decodeSync(Schema.fromJsonString(Schema.Json));

const fixture = (name: string) => ({ name, text: read(name) });

/** A released input with its normalization golden in `<name>.expected.json`. */
const golden = (name: string) => ({
  expected: parseJson(read(name.replace(/\.json$/u, ".expected.json"))),
  name,
});

// The released seal migrates only its mode; every other value is kept.
const migratedSeal = {
  ...Schema.decodeSync(
    Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))
  )(read("seal.json")),
  mode: "deep-audit",
};

const releasedLedger = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      entries: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
      notes: Schema.Array(Schema.Json),
    })
  )
)(read("ledger.json"));

// The released ledger with V2 risk cards on two entries: one with a root cause, one without.
const { entries } = releasedLedger;

const ledgerWithRisk = JSON.stringify({
  ...releasedLedger,
  entries: entries
    .with(0, {
      ...entries[0],
      risk: {
        blastRadius: "cross-boundary",
        impact: "broken-today",
        rootCause: "Missing tenant filter on the batch query",
        triggerRealism: "proven-caller",
      },
    })
    .with(3, {
      ...entries[3],
      risk: {
        blastRadius: "local",
        impact: "regression-risk",
        triggerRealism: "boundary-input",
      },
    }),
});

const profile = {
  policy: "deep-audit",
  ...Schema.decodeSync(Schema.fromJsonString(Schema.JsonObject))(
    read("directorate.scopes.json")
  ),
  budget_minutes: 30,
  recheck_budget_minutes: 12,
  panel: {
    enabled: false,
    models: [{ model: "test/model", variant: "high" }],
    budget_minutes: 50,
  },
  lenses: { disabled: ["ux"] },
};

const contracts = [
  {
    current: [
      fixture("seal.v2.json"),
      fixture("seal.since.json"),
      ...["draft", "local"].map((scope) => ({
        name: `seal with frozen profile and ${scope} scope`,
        text: JSON.stringify({
          ...Schema.decodeSync(Schema.fromJsonString(Schema.JsonObject))(
            read("seal.since.json")
          ),
          profile: {
            name: "release",
            ...profile,
            default_scope: scope,
            description: scope === "draft" ? "Release readiness" : undefined,
          },
          lensesOff: ["ux"],
        }),
      })),
    ],
    name: "seal.json",
    normalized: [{ expected: migratedSeal, name: "seal.json" }],
    roundTrip: sealRoundTrip,
    stored: SealJson.to.ast,
  },
  {
    current: [
      fixture("ledger.json"),
      fixture("ledger.investigation.json"),
      { name: "ledger.json with risk cards", text: ledgerWithRisk },
    ],
    name: "ledger.json",
    normalized: [],
    roundTrip: ledgerRoundTrip,
    stored: LedgerJson.to.ast,
  },
  {
    current: [
      fixture("directorate.v2.json"),
      fixture("directorate.scopes.json"),
      {
        name: "profile config",
        text: JSON.stringify({
          version: SETTINGS_VERSION,
          default_profile: "release",
          auto: false,
          profiles: {
            release: profile,
            quick: {
              ...profile,
              description: "Small bug fixes",
              default_scope: "local",
            },
          },
        }),
      },
      {
        name: "standalone auto override",
        text: JSON.stringify({ auto: false }),
      },
    ],
    name: "directorate.json",
    normalized: [
      golden("directorate.json"),
      golden("directorate.sparse.json"),
      golden("directorate.empty-sections.json"),
      // 0.6 wrote profiles without a version.
      golden("directorate.profiles.json"),
    ],
    roundTrip: settingsRoundTrip,
    stored: SettingsJson.to.ast,
  },
];

const isJsonObject = Schema.is(Schema.JsonObject);
const isJsonArray = Schema.is(Schema.Array(Schema.Json));

/** Walk the encoded schema with the corpus, narrowing the examples at each node. */
const missingPaths = (
  encoded: SchemaAST.AST,
  corpus: readonly Schema.Json[]
) => {
  const missing: string[] = [];

  const check = (
    ast: SchemaAST.AST,
    path: string,
    examples: readonly (Schema.Json | undefined)[]
  ) => {
    const present = examples.filter((value) => value !== undefined);

    if (present.length === 0) {
      missing.push(path);
    } else {
      walk(ast, path, present);
    }
  };

  const walk = (
    ast: SchemaAST.AST,
    path: string,
    examples: readonly Schema.Json[]
  ) => {
    if (SchemaAST.isObjects(ast)) {
      const objects = examples.filter(isJsonObject);

      for (const { name, type } of ast.propertySignatures) {
        const key = String(name);
        check(
          type,
          `${path}.${key}`,
          objects.map((value) =>
            Object.hasOwn(value, key) ? value[key] : undefined
          )
        );
      }

      for (const { parameter, type } of ast.indexSignatures) {
        const matches = Schema.is(Schema.make(parameter));
        check(
          type,
          `${path}.*`,
          objects.flatMap((value) =>
            Object.entries(value).flatMap(([key, child]) =>
              matches(key) ? [child] : []
            )
          )
        );
      }
    } else if (SchemaAST.isArrays(ast)) {
      const arrays = examples.filter(isJsonArray);

      for (const [index, element] of ast.elements.entries()) {
        check(
          element,
          `${path}[${index}]`,
          arrays.map((value) => value[index])
        );
      }

      const [rest, ...tail] = ast.rest;

      if (rest) {
        check(
          rest,
          `${path}[]`,
          arrays.flatMap((value) =>
            value.slice(ast.elements.length, value.length - tail.length)
          )
        );
      }

      for (const [index, element] of tail.entries()) {
        const fromEnd = tail.length - index;
        check(
          element,
          `${path}[-${fromEnd}]`,
          arrays.map((value) => value.at(-fromEnd))
        );
      }
    } else if (SchemaAST.isUnion(ast)) {
      const members = ast.types.filter((type) => !SchemaAST.isUndefined(type));

      // Literal alternatives have the same shape; undefined does not reach JSON.
      if (members.every(SchemaAST.isLiteral)) {
        return;
      }

      for (const [index, member] of members.entries()) {
        const decode = Schema.decodeUnknownOption(
          Schema.make<Schema.Codec<unknown>>(member),
          { onExcessProperty: "error" }
        );

        const at = members.length > 1 ? `${path || "$"} member ${index}` : path;

        check(
          member,
          at,
          examples.filter((value) => Option.isSome(decode(value)))
        );
      }
    }
  };

  walk(encoded, "", corpus);

  return missing;
};

for (const contract of contracts) {
  test(`${contract.name}: stored fixtures round-trip without changing their JSON values`, () => {
    for (const { name, text } of contract.current) {
      assert.deepEqual(
        parseJson(contract.roundTrip(text)),
        parseJson(text),
        name
      );
    }
  });

  for (const { expected, name } of contract.normalized) {
    test(`${contract.name}: ${name} normalizes to its golden and stays normalized`, () => {
      assert.deepEqual(parseJson(contract.roundTrip(read(name))), expected);
      assert.deepEqual(
        parseJson(contract.roundTrip(JSON.stringify(expected))),
        expected
      );
    });
  }

  test(`${contract.name}: the corpus covers every encoded field path and shape-changing union member`, () => {
    const corpus = [
      ...contract.current.map(({ text }) => parseJson(text)),
      ...contract.normalized.flatMap(({ expected, name }) => [
        parseJson(read(name)),
        expected,
      ]),
    ];

    assert.deepEqual(
      missingPaths(SchemaAST.toEncoded(contract.stored), corpus),
      []
    );
  });
}

test("directorate.json: an unknown key is rejected, not dropped", () => {
  assert.throws(() => settingsRoundTrip('{\n  "mdoe": "full"\n}\n'));
});

test("directorate.json: legacy settings without explicit panel seats still round-trip", () => {
  const legacy = '{"panel":{"enabled":true}}';
  assert.deepEqual(parseJson(settingsRoundTrip(legacy)), {
    panel: { enabled: true },
  });
});

test("directorate.json: an explicit empty panel seat list is rejected before normalization", () => {
  assert.throws(
    () => settingsRoundTrip('{"panel":{"enabled":true,"models":[]}}'),
    /at least 1.*\["panel"\]\["models"\]/su
  );
});

test("seal.json: the root re-applies the Window check, so a deadline before createdAt does not decode", () => {
  const createdAt = "2026-03-01T10:00:00.000Z";

  const stored = {
    ...Schema.decodeSync(
      Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))
    )(read("seal.v2.json")),
    createdAt,
  };

  const decode = Schema.decodeSync(SealJson);

  assert.throws(
    () =>
      decode(
        JSON.stringify({ ...stored, deadline: "2026-03-01T09:59:59.999Z" })
      ),
    /deadline must not precede createdAt/u
  );

  // A deadline at createdAt is a spent window, not a broken one.
  const spent = JSON.stringify({ ...stored, deadline: createdAt });

  assert.deepEqual(parseJson(sealRoundTrip(spent)), parseJson(spent));
});

test("[case:directive-marker] the Directive marker: callers' histories keep its spelling, and it relays the filed Directive byte for byte", () => {
  const seal = SealIdSchema.make("directorate-20260101000000-aaaaaa");
  const marker = directiveMarker(seal);

  assert.equal(
    marker,
    '<directorate-directive seal="directorate-20260101000000-aaaaaa" />'
  );
  assert.deepEqual(directiveMarkers(`Preface.\n\n${marker}\n`), [seal]);
  assert.deepEqual(
    directiveMarkers('<directorate-directive seal="not-a-seal" />'),
    []
  );

  // Replacement patterns in the Directive are text, not instructions.
  const directive = "**Directive** costs $& and $1 `$'`";

  assert.equal(
    withDirectives(`Preface.\n\n${marker}`, new Map([[seal, directive]])),
    `Preface.\n\n${directive}`,
    "[assert:directive-byte-for-byte] the relayed Directive is the filed text, byte for byte"
  );

  assert.equal(
    filedDirectiveReply(seal, "**Directive**"),
    [
      "Filed. The Directorate relays this Directive to your caller from its records, verbatim. End your answer with exactly this line, and write nothing after it:",
      '<directorate-directive seal="directorate-20260101000000-aaaaaa" />',
      "Write nothing else, unless the caller asked a direct question the Directive does not answer: then put at most two sentences before that line. Never restate, summarize, or re-type the Directive.",
      "The filed Directive, for reference:",
      "**Directive**",
    ].join("\n\n"),
    "the Liaison hears the marker to end with, then the filed Directive for reference"
  );
});

test("seal.json: a legacy mode migrates once and stays migrated; a current seal is left alone", () => {
  const legacy = read("seal.json");
  const migrated = Option.getOrThrow(migrateSealText(legacy));

  assert.match(migrated, /"mode": "deep-audit"/u);
  assert.ok(Option.isNone(migrateSealText(migrated)));
  assert.ok(Option.isNone(migrateSealText(read("seal.v2.json"))));
  assert.throws(
    () => Schema.decodeSync(SealJson)(legacy),
    /Expected "iterate" \| "standard" \| "deep-audit"/u,
    "no runtime alias: only the migrator reads a legacy mode"
  );
});

test("directorate.json: legacy modes and budget keys migrate to V2, and V2 settings are left alone", () => {
  const cases = [
    [{ mode: "default" }, { mode: "standard" }],
    [{ mode: "code-quality" }, { mode: "standard" }],
    [{ mode: "full" }, { mode: "deep-audit" }],
    [
      { budget_minutes: { "code-quality": 30, default: 25, full: 90 } },
      { budget_minutes: { "deep-audit": 90, standard: 25 } },
    ],
    [
      { budget_minutes: { "code-quality": 30 } },
      { budget_minutes: { standard: 30 } },
    ],
    [
      { budget_minutes: { default: 25, standard: 15 } },
      { budget_minutes: { standard: 15 } },
    ],
  ] as const;

  for (const [legacy, expected] of cases) {
    assert.deepEqual(
      parseJson(settingsRoundTrip(JSON.stringify(legacy))),
      expected,
      JSON.stringify(legacy)
    );
  }

  assert.ok(Option.isNone(migrateSettingsText(read("directorate.v2.json"))));
  assert.ok(Option.isNone(migrateSettingsText("not json")));
  assert.throws(
    () =>
      Schema.decodeSync(SettingsJson)('{"mode":"full"}', {
        onExcessProperty: "error",
      }),
    /Expected "iterate" \| "standard" \| "deep-audit"/u
  );
});
