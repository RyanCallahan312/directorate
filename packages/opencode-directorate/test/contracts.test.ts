import { test } from "bun:test";
// Stored records outlive their writers. Preserve the JSON value, not indentation or object key order.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { Option, Schema, SchemaAST } from "effect";

// ---------- Stored codecs under test ----------
// Moving a codec updates only these import paths; nothing below depends on where the schemas live.
import { LedgerJson } from "../src/ledger/entry.ts";
import {
  directiveMarker,
  directiveMarkers,
  withDirective,
} from "../src/report/relay-marker.ts";
import { SealJson } from "../src/seal/record.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { normalizeSettings, SettingsJson } from "../src/settings/file.ts";

// ---------- end stored codecs ----------

const read = (name: string) =>
  readFileSync(new URL(`stored/${name}`, import.meta.url), "utf-8");

/** What each contract's reader and writer do to stored text, end to end. */
const sealRoundTrip = (text: string) =>
  Schema.encodeSync(SealJson)(Schema.decodeSync(SealJson)(text));

const ledgerRoundTrip = (text: string) =>
  Schema.encodeSync(LedgerJson)(Schema.decodeSync(LedgerJson)(text));

// src/settings/store.ts reads with excess keys rejected, normalizes before writing, and ends the file with a newline.
const settingsRoundTrip = (text: string) =>
  `${Schema.encodeSync(SettingsJson)(
    normalizeSettings(
      Schema.decodeSync(SettingsJson)(text, { onExcessProperty: "error" })
    )
  )}\n`;

const contracts = [
  {
    current: ["seal.json"],
    name: "seal.json",
    roundTrip: sealRoundTrip,
    stored: SealJson.to.ast,
  },
  {
    current: ["ledger.json"],
    name: "ledger.json",
    roundTrip: ledgerRoundTrip,
    stored: LedgerJson.to.ast,
  },
  {
    current: ["directorate.json"],
    name: "directorate.json",
    normalized: ["directorate.sparse.json", "directorate.empty-sections.json"],
    roundTrip: settingsRoundTrip,
    stored: SettingsJson.to.ast,
  },
];

const expectedFor = (normalized: string) =>
  normalized.replace(/\.json$/u, ".expected.json");

const parseJson = Schema.decodeSync(Schema.fromJsonString(Schema.Json));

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
    for (const name of contract.current) {
      const text = read(name);
      assert.deepEqual(
        parseJson(contract.roundTrip(text)),
        parseJson(text),
        name
      );
    }
  });

  for (const name of contract.normalized ?? []) {
    test(`${contract.name}: ${name} normalizes to its golden and stays normalized`, () => {
      const golden = read(expectedFor(name));
      const expected = parseJson(golden);

      assert.deepEqual(parseJson(contract.roundTrip(read(name))), expected);
      assert.deepEqual(parseJson(contract.roundTrip(golden)), expected);
    });
  }

  test(`${contract.name}: the corpus covers every encoded field path and shape-changing union member`, () => {
    const names = [
      ...contract.current,
      ...(contract.normalized ?? []).flatMap((name) => [
        name,
        expectedFor(name),
      ]),
    ];

    const corpus = names.map((name) => parseJson(read(name)));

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
  const stored = { ...JSON.parse(read("seal.json")), createdAt };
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
    withDirective(`Preface.\n\n${marker}`, seal, directive),
    `Preface.\n\n${directive}`,
    "[assert:directive-byte-for-byte] the relayed Directive is the filed text, byte for byte"
  );
});
