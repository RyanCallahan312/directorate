// The pair journal: commit.json is the pair's commit point. A first commit that reached it survives a failing create,
// reads take an unsettled pair from it, and the next single-file write finishes it before writing beside it.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, test } from "node:test";

import { ConfigProvider, Effect, FileSystem, Layer, Schema } from "effect";
import { badArgument } from "effect/PlatformError";

import { LedgerJson } from "../src/feature/ledger/entry.ts";
import { platformLayer } from "../src/index.ts";
import type { Platform } from "../src/index.ts";
import { Records } from "../src/records/records.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { bareSeal, emptyLedger } from "./fixtures.ts";
import { expectWarnings, runPromise, verifyLogs } from "./logs.ts";

afterEach(verifyLogs);

const { existsSync, mkdtempSync, readFileSync } = fs;
const { join } = nodePath;

const ID = SealIdSchema.make("directorate-20260101000000-abcdef");

/** A platform storing seals under a fresh temporary directory. */
const fresh = () => {
  const dir = mkdtempSync(join(tmpdir(), "directorate-journal-"));
  const state = join(dir, "state");

  const layer = platformLayer.pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({
          DIRECTORATE_SETTINGS: join(dir, "directorate.json"),
          DIRECTORATE_STATE_DIR: state,
        })
      )
    )
  );

  return {
    review: join(state, ID),
    run: <A, E>(effect: Effect.Effect<A, E, Platform>) =>
      runPromise(effect.pipe(Effect.provide(layer))),
    state,
  };
};

/** A Records instance over `files`, separate from the platform's own. */
const recordsWith = (files: FileSystem.FileSystem) =>
  Records.pipe(
    Effect.provide(Layer.fresh(Records.layer)),
    Effect.provideService(FileSystem.FileSystem, files)
  );

/** Where a stopped pair commit stopped: before either replacement, between them, or before commit.json was retired. */
const STOPS = ["ledger.json", "seal.json", "commit.json"] as const;

/** The platform's filesystem stopping a pair commit at `stop`: that replacement (or commit.json's removal) fails. */
const stoppingAt = (stop: (typeof STOPS)[number]) =>
  Effect.gen(function* stopping() {
    const real = yield* FileSystem.FileSystem;

    const injected = badArgument({
      description: `injected stop at ${stop}`,
      method: "rename",
      module: "FileSystem",
    });

    return FileSystem.FileSystem.of({
      ...real,
      remove: (path, options) =>
        stop === "commit.json" && path.endsWith("commit.json")
          ? Effect.fail(injected)
          : real.remove(path, options),
      rename: (from, to) =>
        stop !== "commit.json" && to.endsWith(stop)
          ? Effect.fail(injected)
          : real.rename(from, to),
    });
  });

const fixtureLedger = Schema.decodeSync(LedgerJson)(
  readFileSync(new URL("stored/ledger.json", import.meta.url), "utf-8")
);

const g0 = bareSeal({ gen: 0, id: ID, postImage: "worktree" });
const g1 = bareSeal({ gen: 1, id: ID, postImage: "worktree" });
const g2 = bareSeal({ gen: 2, id: ID, postImage: "worktree" });

const ledgerFile = (review: string) =>
  Schema.decodeSync(LedgerJson)(
    readFileSync(join(review, "ledger.json"), "utf-8")
  );

test("a first commit that wrote its journal survives a failing create, and reads take the pair from the journal", async () => {
  const { review, run } = fresh();

  expectWarnings(/finishing the pair commit of \S+: [\s\S]*injected stop/u);

  const opened = await run(
    Effect.gen(function* created() {
      const stopped = yield* recordsWith(yield* stoppingAt("ledger.json"));

      // The journal is written, neither file is replaced, and then the creating body fails.
      const failed = yield* stopped
        .create(
          ID,
          stopped
            .saveBoth(g0, fixtureLedger)
            .pipe(Effect.andThen(Effect.fail("capture failed")))
        )
        .pipe(Effect.flip);

      assert.equal(failed, "capture failed");

      const st = yield* recordsWith(yield* FileSystem.FileSystem);

      return {
        entries: (yield* st.loadLedger(ID)).entries.length,
        gen: (yield* st.load(ID)).gen,
      };
    })
  );

  assert.equal(existsSync(join(review, "commit.json")), true);
  assert.equal(existsSync(join(review, "seal.json")), false);
  assert.deepEqual(opened, { entries: fixtureLedger.entries.length, gen: 0 });
});

test("a create that fails before committing anything removes the directory", async () => {
  const { review, run } = fresh();

  await run(
    Records.use((st) =>
      st.create(ID, Effect.fail("capture failed")).pipe(Effect.flip)
    )
  );

  assert.equal(existsSync(review), false);
});

for (const stop of STOPS) {
  test(`a pair commit stopped at ${stop} reads as the new pair and is finished by the next single-file write`, async () => {
    const { review, run } = fresh();

    expectWarnings(/finishing the pair commit of \S+: [\s\S]*injected stop/u);

    const read = await run(
      Effect.gen(function* stopped() {
        yield* (yield* Records).create(
          ID,
          (yield* Records).saveBoth(g0, emptyLedger)
        );
        yield* (yield* recordsWith(yield* stoppingAt(stop))).saveBoth(
          g1,
          fixtureLedger
        );

        const st = yield* recordsWith(yield* FileSystem.FileSystem);

        return {
          entries: (yield* st.loadLedger(ID)).entries.length,
          gen: (yield* st.load(ID)).gen,
        };
      })
    );

    assert.equal(existsSync(join(review, "commit.json")), true);
    assert.deepEqual(read, { entries: fixtureLedger.entries.length, gen: 1 });

    // The next writer saves the seal alone: the journal is finished first, so the ledger is the journal's.
    await run(Records.use((st) => st.save(g2)));

    assert.equal(existsSync(join(review, "commit.json")), false);
    assert.match(readFileSync(join(review, "seal.json"), "utf-8"), /"gen": 2/u);
    assert.deepEqual(ledgerFile(review), fixtureLedger);
  });
}

test("a ledger saved alone after an unsettled journal is neither shadowed nor undone by it", async () => {
  const { review, run } = fresh();

  expectWarnings(/finishing the pair commit of \S+: [\s\S]*injected stop/u);

  const after = await run(
    Effect.gen(function* single() {
      const st = yield* Records;
      yield* st.create(ID, st.saveBoth(g0, emptyLedger));
      yield* (yield* recordsWith(yield* stoppingAt("ledger.json"))).saveBoth(
        g1,
        fixtureLedger
      );

      yield* st.saveLedger(ID, emptyLedger);
      // A later lock holder finds no journal to replay over the ledger just saved.
      yield* st.withLock(ID, Effect.void);

      return {
        entries: (yield* st.loadLedger(ID)).entries.length,
        gen: (yield* st.load(ID)).gen,
      };
    })
  );

  assert.deepEqual(after, { entries: 0, gen: 1 });
  assert.equal(existsSync(join(review, "commit.json")), false);
  assert.deepEqual(ledgerFile(review), emptyLedger);
});

test("a report published after an unsettled journal keeps the journal's ledger", async () => {
  const { review, run } = fresh();

  expectWarnings(/finishing the pair commit of \S+: [\s\S]*injected stop/u);

  await run(
    Effect.gen(function* published() {
      const st = yield* Records;
      yield* st.create(ID, st.saveBoth(g0, emptyLedger));
      yield* (yield* recordsWith(yield* stoppingAt("seal.json"))).saveBoth(
        g1,
        fixtureLedger
      );
      yield* st.publish(g2, "# Directive\n");
    })
  );

  assert.equal(existsSync(join(review, "commit.json")), false);
  assert.match(readFileSync(join(review, "seal.json"), "utf-8"), /"gen": 2/u);
  assert.equal(
    readFileSync(join(review, "report.md"), "utf-8"),
    "# Directive\n"
  );
  assert.deepEqual(ledgerFile(review), fixtureLedger);
});
