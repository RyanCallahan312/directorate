// Records lookups that never decode more than they must: a missing seal is none, and a damaged one is none but logged.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { test } from "node:test";

import { Effect, Layer, Logger, Schema } from "effect";

import { nodeLayer } from "../src/platform/platform.ts";
import { RecordDamaged, SealNotFound } from "../src/records/record-errors.ts";
import { RecordDiscovery, Records, StateRoot } from "../src/records/records.ts";
import { sealIdOf } from "../src/records/repository.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import type { SealId } from "../src/seal/seal-id.ts";
import { bareSeal, emptyLedger } from "./fixtures.ts";

const { mkdirSync, mkdtempSync, writeFileSync } = fs;
const { join } = nodePath;

const GOOD = SealIdSchema.make("directorate-20260101000000-abcdef");
const DAMAGED = SealIdSchema.make("directorate-20260102000000-abcdef");

/** Records stored under a fresh temporary directory, and the warnings its runs log. */
const fresh = () => {
  const dir = mkdtempSync(join(tmpdir(), "directorate-find-"));
  const state = join(dir, "state");
  const warnings: string[] = [];

  const capture = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn") {
      warnings.push(JSON.stringify(message));
    }
  });

  const layer = Records.layer.pipe(
    Layer.provide(Layer.succeed(StateRoot, state)),
    Layer.provideMerge(nodeLayer)
  );

  return {
    run: <A, E>(effect: Effect.Effect<A, E, Records | RecordDiscovery>) =>
      Effect.runPromise(
        effect.pipe(Effect.provide(Layer.merge(layer, Logger.layer([capture]))))
      ),
    state,
    warnings,
  };
};

/** A stored seal under `id`, written through the repository. */
const saved = (state: string, id: SealId) => {
  mkdirSync(join(state, id), { recursive: true });

  return Records.use((st) =>
    st.saveBoth(bareSeal({ gen: 0, id, postImage: "worktree" }), emptyLedger)
  );
};

test("malformed seal IDs have caller-specific hints and a valid missing ID names the searched root", async () => {
  const { run, state, warnings } = fresh();
  const bad = "not-a-seal";
  const door = await run(sealIdOf(bad, "door").pipe(Effect.flip));
  const lookup = await run(sealIdOf(bad, "lookup").pipe(Effect.flip));

  const missing = await run(
    Records.use((st) => st.load(GOOD).pipe(Effect.flip))
  );

  assert.equal(await run(sealIdOf(GOOD, "door")), GOOD);
  assert.ok(Schema.is(SealNotFound)(door));
  assert.equal(door.id, bad);
  assert.equal(door.root, undefined);
  assert.equal(door.hint, "Call directorate_seal first.");
  assert.equal(door.message, `Unknown seal id "${bad}". ${door.hint}`);
  assert.ok(Schema.is(SealNotFound)(lookup));
  assert.equal(lookup.id, bad);
  assert.equal(lookup.root, undefined);
  assert.equal(
    lookup.hint,
    "Call directorate_seal first, or directorate_ledger_list with no seal to list recent seals."
  );
  assert.equal(lookup.message, `Unknown seal id "${bad}". ${lookup.hint}`);
  assert.ok(Schema.is(SealNotFound)(missing));
  assert.equal(missing.id, GOOD);
  assert.equal(missing.root, state);
  assert.equal(missing.hint, undefined);
  assert.equal(missing.message, `Seal ${GOOD} not found under ${state}.`);
  assert.deepEqual(warnings, []);
});

test("required absence, malformed data and an unreadable record keep distinct damage details", async () => {
  const { run, state } = fresh();
  const seal = bareSeal({ gen: 0, id: GOOD, postImage: "worktree" });
  const ledger = join(state, GOOD, "ledger.json");

  const loadLedger = (required: boolean) =>
    run(
      Records.use((st) => st.loadLedger(GOOD, { required }).pipe(Effect.flip))
    );

  await run(Records.use((st) => st.create(GOOD, st.save(seal))));
  assert.deepEqual(
    await run(Records.use((st) => st.loadLedger(GOOD))),
    emptyLedger
  );

  const missing = await loadLedger(true);
  assert.ok(Schema.is(RecordDamaged)(missing));
  assert.equal(missing.id, GOOD);
  assert.equal(missing.what, `The ledger for ${GOOD} is missing.`);
  assert.equal(missing.detail, undefined);
  assert.equal(missing.message, missing.what);

  writeFileSync(ledger, "{ not json");
  const malformed = await loadLedger(false);
  assert.ok(Schema.is(RecordDamaged)(malformed));
  assert.equal(malformed.id, GOOD);
  assert.equal(
    malformed.what,
    `Ledger for ${GOOD} is damaged; refusing to treat it as empty`
  );
  assert.ok(malformed.detail);
  assert.equal(malformed.message, `${malformed.what}: ${malformed.detail}`);

  fs.unlinkSync(ledger);
  mkdirSync(ledger);
  const unreadable = await loadLedger(false);
  assert.ok(Schema.is(RecordDamaged)(unreadable));
  assert.equal(unreadable.id, GOOD);
  assert.equal(unreadable.what, `Cannot read ledger for ${GOOD}`);
  assert.ok(unreadable.detail);
  assert.equal(unreadable.message, `${unreadable.what}: ${unreadable.detail}`);
});

test("find reads a missing seal as none, without a warning", async () => {
  const { run, warnings } = fresh();

  const found = await run(Records.use((st) => st.find(GOOD)));

  assert.equal(found, undefined);
  assert.deepEqual(warnings, []);
});

test("find reads a damaged seal as none and warns; lists skip it", async () => {
  const { run, state, warnings } = fresh();

  const out = await run(
    Effect.gen(function* damaged() {
      yield* saved(state, GOOD);
      mkdirSync(join(state, DAMAGED));
      writeFileSync(join(state, DAMAGED, "seal.json"), "{ not json");

      const st = yield* Records;
      const discovery = yield* RecordDiscovery;

      return {
        found: yield* st.find(DAMAGED),
        good: (yield* st.find(GOOD))?.id,
        list: (yield* discovery.list()).map((s) => s.id),
        without: (yield* discovery.listWithout(new Set())).map((s) => s.id),
      };
    })
  );

  assert.deepEqual(out, {
    found: undefined,
    good: GOOD,
    list: [GOOD],
    without: [GOOD],
  });
  assert.ok(
    warnings.some((w) => w.includes(DAMAGED) && w.includes("is damaged")),
    `expected a warning naming ${DAMAGED}: ${warnings.join("\n")}`
  );
});
