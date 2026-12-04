import { afterAll, test } from "bun:test";
// Stored records outlive their writers. Preserve the JSON value, not indentation or object key order.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";

import {
  ConfigProvider,
  Effect,
  FileSystem,
  Layer,
  Option,
  Schema,
  SchemaAST,
} from "effect";

import { platformLayer } from "../src/composition.ts";
// ---------- Stored codecs under test ----------
// Moving a codec updates only these import paths; nothing below depends on where the schemas live.
import { LedgerJson } from "../src/feature/ledger/entry.ts";
import {
  normalizeSettings,
  SettingsJson,
} from "../src/feature/settings/file.ts";
import { Records, ReportPublication } from "../src/records/records.ts";
import { SealJson } from "../src/seal/record.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { BindingIntent } from "../src/workflow/review/binding/intent.ts";
import { ShipState, toStored } from "../src/workflow/ship/state.ts";
import { AttachIntent } from "../src/workflow/ship/storage.ts";
import { bareSeal, emptyLedger } from "./fixtures.ts";
import { runPromise } from "./logs.ts";
import { registerWireSuite } from "./wire/suite.ts";
// ---------- end stored codecs ----------

registerWireSuite();

/** The host's plugin storage holds ship state as a JSON value under `ship:<sessionID>`; it is stored as this text. */
const ShipJson = Schema.fromJsonString(ShipState, { space: 2 });

const read = (name: string) =>
  readFileSync(new URL(`stored/${name}`, import.meta.url), "utf-8");

/** A pending-binding intent, as Binding writes it under `<StateRoot>/.bindings/<session>.json`. */
const IntentJson = Schema.fromJsonString(BindingIntent);

/** An attach in flight, as plugin storage holds it under `ship-attach:<sessionID>`, stored as this text. */
const AttachJson = Schema.fromJsonString(AttachIntent, { space: 2 });

/** What each contract's reader and writer do to stored text, end to end. */
const sealRoundTrip = (text: string) =>
  Schema.encodeSync(SealJson)(Schema.decodeSync(SealJson)(text));

const ledgerRoundTrip = (text: string) =>
  Schema.encodeSync(LedgerJson)(Schema.decodeSync(LedgerJson)(text));

// feature/settings/store.ts reads with excess keys rejected, normalizes before writing, and ends the file with a newline.
const settingsRoundTrip = (text: string) =>
  `${Schema.encodeSync(SettingsJson)(
    normalizeSettings(
      Schema.decodeSync(SettingsJson)(text, { onExcessProperty: "error" })
    )
  )}\n`;

// workflow/ship/storage.ts decodes with default options (unknown keys dropped), and the Ship actor writes the decoded
// value back.
const shipRoundTrip = (text: string) =>
  Schema.encodeSync(ShipJson)(Schema.decodeSync(ShipJson)(text));

// workflow/review/binding.ts reads an intent with default options and writes the decoded value back.
const intentRoundTrip = (text: string) =>
  Schema.encodeSync(IntentJson)(Schema.decodeSync(IntentJson)(text));

// workflow/ship/storage.ts reads the attach intent with default options and writes it as encoded.
const attachRoundTrip = (text: string) =>
  Schema.encodeSync(AttachJson)(Schema.decodeSync(AttachJson)(text));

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
  {
    current: [
      "ship.json",
      "ship.waiting.json",
      "ship.paused.json",
      "ship.complete.json",
    ],
    name: "ship state",
    roundTrip: shipRoundTrip,
    stored: ShipJson.to.ast,
  },
  {
    current: ["binding-intent.json", "binding-intent.legacy.json"],
    name: "binding intent",
    roundTrip: intentRoundTrip,
    stored: IntentJson.to.ast,
  },
  {
    current: ["ship-attach.json"],
    name: "ship attach intent",
    roundTrip: attachRoundTrip,
    stored: AttachJson.to.ast,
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

test("ship state: supported step forms round-trip and invalid steps are rejected", () => {
  const stored = JSON.parse(read("ship.json"));

  for (const [step, form] of [
    ["review", "Review"],
    ["finish", "Finish"],
    ["resume:directorate-20260102000000-bbbbbb", "Resume"],
    ["fix:directorate-20260102000000-bbbbbb", "Fix"],
    ["recheck:directorate-20260102000000-bbbbbb:fp-1", "Recheck"],
    ["recheck:directorate-20260102000000-bbbbbb:fp:with:colons", "Recheck"],
  ] as const) {
    const text = JSON.stringify({ ...stored, step }, undefined, 2);

    assert.deepEqual(parseJson(shipRoundTrip(text)), parseJson(text), step);
    assert.equal(Schema.decodeSync(ShipJson)(text).step?._tag, form, step);
  }

  for (const step of [
    "fix",
    // A step whose seal is not a seal id names no seal.
    "fix:not-a-seal",
    "recheck:directorate-20260102000000-bbbbbb",
    "triage:directorate-20260102000000-bbbbbb",
  ]) {
    const text = JSON.stringify({ ...stored, step }, undefined, 2);

    assert.throws(() => shipRoundTrip(text), /not a ship step/u, step);
  }
});

test("ship state: the plugin writer drops unknown fields without changing known values", () => {
  for (const name of [
    "ship.json",
    "ship.waiting.json",
    "ship.paused.json",
    "ship.complete.json",
  ]) {
    const expected = JSON.parse(read(name));
    const input = JSON.stringify({ ...expected, unexpected: true });

    assert.deepEqual(
      toStored(Schema.decodeSync(ShipJson)(input)),
      expected,
      name
    );
  }
});

test("ship state: a missing or unknown status and a null step do not decode", () => {
  const stored = JSON.parse(read("ship.json"));

  for (const invalid of [
    { ...stored, status: undefined },
    { ...stored, status: "Active" },
    { ...stored, step: null },
  ]) {
    assert.throws(() => shipRoundTrip(JSON.stringify(invalid)));
  }
});

test("directorate.json: an unknown key is rejected, not dropped", () => {
  assert.throws(() => settingsRoundTrip('{\n  "mdoe": "full"\n}\n'));
});

test("seal.json: the root re-applies the Window check, so a deadline before createdAt does not decode", () => {
  const text = read("seal.json");
  const stored = JSON.parse(text);

  assert.throws(
    () =>
      sealRoundTrip(
        JSON.stringify({ ...stored, deadline: "2026-03-01T09:59:59.999Z" })
      ),
    /deadline must not precede createdAt/u
  );

  // A deadline at createdAt is a spent window, not a broken one.
  const spent = JSON.stringify(
    { ...stored, deadline: stored.createdAt },
    undefined,
    2
  );

  assert.deepEqual(parseJson(sealRoundTrip(spent)), parseJson(spent));
});

test("binding intent: a legacy intent, written before a Location or a marker repair was recorded, still decodes", () => {
  const legacy = Schema.decodeSync(IntentJson)(
    read("binding-intent.legacy.json")
  );

  assert.equal(legacy.location, undefined);
  assert.equal(legacy.kind, "replace");

  const repair = Schema.decodeSync(IntentJson)(read("binding-intent.json"));

  assert.equal(repair.kind, "repair");
  assert.equal(repair.location, '["/work/repo",""]');
});

/** The epilogue note test's own state root, never the user's. */
const stateDir = mkdtempSync(nodePath.join(tmpdir(), "directorate-contracts-"));

afterAll(() => rmSync(stateDir, { force: true, recursive: true }));

test("epilogue.owed: the owed-epilogue note is the empty file a filing publishes beside its seal, read back as owed until the epilogue ran", () =>
  runPromise(
    Effect.gen(function* owed() {
      const store = yield* Records;
      const fs = yield* FileSystem.FileSystem;

      const seal = bareSeal({
        id: SealIdSchema.make("directorate-20260103000000-cccccc"),
      });

      const note = nodePath.join(store.root, seal.id, "epilogue.owed");

      yield* store.create(seal.id, store.saveBoth(seal, emptyLedger));
      const publication = yield* ReportPublication;
      yield* publication.publish(
        seal.withProtocol({ reportedAt: seal.createdAt }),
        "# Directive"
      );

      assert.equal(yield* fs.readFileString(note), read("epilogue.owed"));
      assert.deepEqual(yield* publication.owedEpilogues, [seal.id]);

      yield* publication.epilogueDone(seal.id);
      assert.deepEqual(yield* publication.owedEpilogues, []);
    }).pipe(
      Effect.provide(
        platformLayer.pipe(
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnvRecord({
                DIRECTORATE_STATE_DIR: stateDir,
              })
            )
          )
        )
      )
    )
  ));
