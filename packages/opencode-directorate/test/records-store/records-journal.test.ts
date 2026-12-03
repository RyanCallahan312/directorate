// The pair journal: commit.json is the pair's commit point. A first commit that reached it survives a failing create,
// reads take an unsettled pair from it, and the next single-file write finishes it before writing beside it.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, test } from "node:test";

import {
  ConfigProvider,
  Cause,
  DateTime,
  Deferred,
  Effect,
  Equal,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Result,
  Schema,
} from "effect";
import { badArgument } from "effect/PlatformError";

import { platformLayer } from "../../src/composition.ts";
import type { Platform } from "../../src/composition.ts";
import { Ledger, LedgerJson } from "../../src/feature/ledger/entry.ts";
import {
  Records,
  ReportPublication,
  sameVersion,
  StateRoot,
} from "../../src/records/records.ts";
import { SealJson } from "../../src/seal/record.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
import { expectWarnings, runPromise, verifyLogs } from "../logs.ts";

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
  readFileSync(new URL("../stored/ledger.json", import.meta.url), "utf-8")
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

test("invalid in-memory seals and ledgers defect before any stored document is replaced", async () => {
  const { review, run } = fresh();
  const seal = bareSeal({ gen: 1, id: ID, postImage: "worktree" });
  const badLedger = Ledger.make({ entries: [], notes: [] });

  await run(
    Effect.gen(function* encoding() {
      const store = yield* Records;
      yield* store.create(ID, store.saveBoth(g0, emptyLedger));
      const sealPath = join(review, "seal.json");
      const ledgerPath = join(review, "ledger.json");
      const beforeSeal = readFileSync(sealPath, "utf-8");
      const beforeLedger = readFileSync(ledgerPath, "utf-8");
      Object.defineProperty(seal, "gen", { value: "not a number" });
      Object.defineProperty(badLedger, "entries", { value: "not a list" });

      for (const write of [
        store.save(seal),
        store.saveBoth(seal, emptyLedger),
        store.saveLedger(ID, badLedger),
        store.saveBoth(g0, badLedger),
      ]) {
        const exit = yield* Effect.exit(write);
        assert.ok(
          Exit.isFailure(exit) && Cause.hasDies(exit.cause),
          "invalid encoding must defect"
        );
        assert.equal(existsSync(join(review, "commit.json")), false);
        assert.equal(readFileSync(sealPath, "utf-8"), beforeSeal);
        assert.equal(readFileSync(ledgerPath, "utf-8"), beforeLedger);
      }
    })
  );
});

test("the journal rename commits both texts, and replay retires it only after both canonical replacements", async () => {
  const { review, run } = fresh();
  const journal = join(review, "commit.json");
  const ledger = join(review, "ledger.json");
  const seal = join(review, "seal.json");
  const operations: string[] = [];

  expectWarnings(/finishing the pair commit of \S+: [\s\S]*injected stop/u);

  await run(
    Effect.gen(function* journalOrder() {
      const native = yield* FileSystem.FileSystem;
      const stopped = yield* stoppingAt("seal.json");
      const store = yield* Records;
      yield* store.create(ID, store.saveBoth(g0, emptyLedger));
      let interrupted = true;

      const observed = yield* recordsWith(
        FileSystem.FileSystem.of({
          ...native,
          remove: (path, options) =>
            native.remove(path, options).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (path === journal) {
                    operations.push("retire journal");
                  }
                })
              )
            ),
          rename: (from, to) =>
            (interrupted ? stopped : native).rename(from, to).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (to === journal || to === ledger || to === seal) {
                    operations.push(nodePath.basename(to));
                  }
                })
              )
            ),
        })
      );

      yield* observed.saveBoth(g1, fixtureLedger);
      assert.deepEqual(operations, ["commit.json", "ledger.json"]);
      assert.match(readFileSync(seal, "utf-8"), /"gen": 0/u);
      assert.deepEqual(ledgerFile(review), fixtureLedger);

      const texts = yield* Schema.decodeEffect(
        Schema.fromJsonString(
          Schema.Struct({ ledger: Schema.String, seal: Schema.String })
        )
      )(readFileSync(journal, "utf-8"));

      assert.equal(texts.ledger, readFileSync(ledger, "utf-8"));
      assert.equal(texts.seal, yield* Schema.encodeEffect(SealJson)(g1));
      assert.equal((yield* observed.load(ID)).gen, 1);
      assert.deepEqual(yield* observed.loadLedger(ID), fixtureLedger);
      assert.deepEqual(operations, ["commit.json", "ledger.json"]);

      interrupted = false;
      yield* observed.settle(ID);
      assert.deepEqual(operations, [
        "commit.json",
        "ledger.json",
        "ledger.json",
        "seal.json",
        "retire journal",
      ]);
      assert.equal(readFileSync(seal, "utf-8"), texts.seal);
      assert.equal(existsSync(journal), false);
    })
  );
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
      assert.deepEqual(
        yield* st.loadLedger(ID),
        emptyLedger,
        "the new standalone ledger is visible before any later replay"
      );
      // A later settle finds no journal to replay over the ledger just saved.
      yield* st.settle(ID);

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
      yield* (yield* ReportPublication).publish(g2, "# Directive\n");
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

test("filing finishes a pending pair before publishing the report and keeps the marker until acknowledgement", async () => {
  const { review, run, state } = fresh();
  const operations: string[] = [];
  const text = "# Final Directive\n";
  const reported = g2.withProtocol({ reportedAt: DateTime.makeUnsafe(42) });

  expectWarnings(/finishing the pair commit of \S+: [\s\S]*injected stop/u);

  await run(
    Effect.gen(function* filing() {
      const st = yield* Records;
      yield* st.create(ID, st.saveBoth(g0, emptyLedger));
      yield* (yield* recordsWith(yield* stoppingAt("seal.json"))).saveBoth(
        g1,
        fixtureLedger
      );

      const native = yield* FileSystem.FileSystem;

      const files = FileSystem.FileSystem.of({
        ...native,
        rename: (from, to) =>
          native.rename(from, to).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                operations.push(nodePath.basename(to));
              })
            )
          ),
      });

      yield* Effect.gen(function* publishing() {
        const publication = yield* ReportPublication;
        assert.equal(
          yield* publication.readReport(ID),
          `${ID} was reported, but its report file is missing.`
        );
        assert.deepEqual(yield* publication.owedEpilogues, []);
        yield* publication.publish(reported, text);
        assert.deepEqual(operations, [
          "ledger.json",
          "seal.json",
          "epilogue.owed",
          "report.md",
          "seal.json",
        ]);
        assert.equal(yield* publication.readReport(ID), text);
        assert.equal(readFileSync(join(review, "epilogue.owed"), "utf-8"), "");
        assert.equal(
          readFileSync(join(review, "seal.json"), "utf-8"),
          yield* Schema.encodeEffect(SealJson)(reported)
        );
        assert.deepEqual(yield* publication.owedEpilogues, [ID]);
        yield* publication.epilogueDone(ID);
        assert.deepEqual(yield* publication.owedEpilogues, []);
        assert.equal(existsSync(join(review, "epilogue.owed")), false);
        assert.equal(yield* publication.readReport(ID), text);
      }).pipe(
        Effect.provide(Layer.fresh(Records.layer)),
        Effect.provideService(FileSystem.FileSystem, files),
        Effect.provideService(StateRoot, state)
      );
    })
  );
});

test("open reads the seal, the ledger and the version they came from, preferring an unsettled journal", async () => {
  const { run } = fresh();

  expectWarnings(/finishing the pair commit of \S+: [\s\S]*injected stop/u);

  const opened = await run(
    Effect.gen(function* opening() {
      const st = yield* Records;
      yield* st.create(ID, st.saveBoth(g0, emptyLedger));
      yield* (yield* recordsWith(yield* stoppingAt("seal.json"))).saveBoth(
        g1,
        fixtureLedger
      );

      const review = yield* st.open(ID);

      return {
        current: sameVersion(review.version, yield* st.version(ID)),
        entries: review.ledger.entries.length,
        gen: review.seal.gen,
        journal: review.version.commit !== null,
      };
    })
  );

  assert.deepEqual(opened, {
    current: true,
    entries: fixtureLedger.entries.length,
    gen: 1,
    journal: true,
  });
});

test(
  "interrupting a started revision commit leaves its completed single-file write on disk",
  { timeout: 10_000 },
  async () => {
    const { review, run } = fresh();

    await run(
      Effect.gen(function* interruptedCommit() {
        const records = yield* Records;
        yield* records.create(ID, records.saveBoth(g0, fixtureLedger));
        const real = yield* FileSystem.FileSystem;
        const entered = yield* Deferred.make<true>();
        const proceed = yield* Deferred.make<true>();

        const writer = yield* recordsWith(
          FileSystem.FileSystem.of({
            ...real,
            rename: (from, to) =>
              to === join(review, "seal.json")
                ? Deferred.succeed(entered, true).pipe(
                    Effect.andThen(Deferred.await(proceed)),
                    Effect.andThen(real.rename(from, to))
                  )
                : real.rename(from, to),
          })
        );

        const commit = yield* writer
          .commit(ID, { out: undefined, seal: g1 })
          .pipe(Effect.forkChild);

        yield* Deferred.await(entered);
        commit.interruptUnsafe();
        yield* Deferred.succeed(proceed, true);
        yield* Fiber.await(commit);
        assert.equal(
          (yield* records.open(ID)).seal.gen,
          1,
          "the started revision must reach disk"
        );
        assert.deepEqual(ledgerFile(review), fixtureLedger);
      })
    );
  }
);

test("commit writes what a revision changed by the door's rule and returns the version after it", async () => {
  const { review, run } = fresh();

  const seen = await run(
    Effect.gen(function* committing() {
      const st = yield* Records;
      yield* st.create(ID, st.saveBoth(g0, emptyLedger));
      const start = yield* st.version(ID);

      // Nothing changed: no write, the same version.
      const none = yield* st.commit(ID, { out: undefined });
      const unchanged = sameVersion(start, none);

      // The ledger alone leaves seal.json untouched.
      const ledgerOnly = yield* st.commit(ID, {
        ledger: fixtureLedger,
        out: undefined,
      });

      // The seal alone leaves ledger.json untouched.
      const sealOnly = yield* st.commit(ID, { out: undefined, seal: g1 });

      // Both commit as a pair, retiring the journal.
      const pair = yield* st.commit(ID, {
        ledger: emptyLedger,
        out: undefined,
        seal: g2,
      });

      // A report is published with its reported seal.
      const filed = yield* st.commit(ID, {
        out: undefined,
        report: "# Directive\n",
        seal: g2,
      });

      return {
        filed: sameVersion(filed, yield* st.version(ID)),
        ledgerOnly:
          !sameVersion(start, ledgerOnly) &&
          Equal.equals(start.seal, ledgerOnly.seal),
        pair: pair.commit === null && !sameVersion(sealOnly, pair),
        sealOnly:
          !sameVersion(ledgerOnly, sealOnly) &&
          Equal.equals(ledgerOnly.ledger, sealOnly.ledger),
        unchanged,
      };
    })
  );

  assert.deepEqual(seen, {
    filed: true,
    ledgerOnly: true,
    pair: true,
    sealOnly: true,
    unchanged: true,
  });
  assert.equal(
    readFileSync(join(review, "report.md"), "utf-8"),
    "# Directive\n"
  );
  assert.match(readFileSync(join(review, "seal.json"), "utf-8"), /"gen": 2/u);
  assert.deepEqual(ledgerFile(review), emptyLedger);

  if (process.platform !== "win32") {
    for (const name of ["seal.json", "ledger.json", "report.md"]) {
      assert.equal(
        fs.statSync(join(review, name)).mode % 0o100,
        0,
        `${name} is private`
      );
    }
  }
});

test("the version changes with every committed write, even one that keeps the file's size", async () => {
  const { run } = fresh();

  const same = await run(
    Effect.gen(function* versions() {
      const st = yield* Records;
      yield* st.create(ID, st.save(g0));
      const first = yield* st.version(ID);
      const again = yield* st.version(ID);

      // The same text again: a new file renamed into place, so a new identity.
      yield* st.save(g0);

      return {
        rewritten: sameVersion(first, yield* st.version(ID)),
        stable: sameVersion(first, again),
      };
    })
  );

  assert.deepEqual(same, { rewritten: false, stable: true });
});

test("load and open keep a stored seal's embedded identity rather than the directory identity", async () => {
  const { review, run } = fresh();
  const embedded = SealIdSchema.make("directorate-20260101000000-fedcba");
  const other = bareSeal({ gen: 2, id: embedded, postImage: "worktree" });
  const text = Schema.encodeSync(SealJson)(other);

  await run(
    Records.use((store) => store.create(ID, store.saveBoth(g0, fixtureLedger)))
  );
  fs.writeFileSync(join(review, "seal.json"), text);

  await run(
    Records.use((store) =>
      Effect.gen(function* read() {
        assert.equal((yield* store.load(ID)).id, embedded);
        const opened = yield* store.open(ID);
        assert.equal(opened.seal.id, embedded);
        assert.deepEqual(opened.ledger, fixtureLedger);
        assert.equal(opened.version.commit, null);
      })
    )
  );
});

test("version distinguishes a missing file, unreported mtime and other stat failures", async () => {
  const { review, run } = fresh();
  const sealPath = join(review, "seal.json");

  const denied = badArgument({
    description: "injected seal stat failure",
    method: "stat",
    module: "FileSystem",
  });

  await run(
    Effect.gen(function* versions() {
      const store = yield* Records;
      yield* store.create(ID, store.save(g0));
      const real = yield* FileSystem.FileSystem;

      const unknown = yield* recordsWith(
        FileSystem.FileSystem.of({
          ...real,
          stat: (path) =>
            real
              .stat(path)
              .pipe(
                Effect.map((info) =>
                  path === sealPath ? { ...info, mtime: Option.none() } : info
                )
              ),
        })
      );

      const observed = yield* unknown.version(ID);
      assert.equal(observed.seal?.mtime, null);
      assert.equal(observed.ledger, null);
      assert.equal(observed.commit, null);

      const blocked = yield* recordsWith(
        FileSystem.FileSystem.of({
          ...real,
          stat: (path) =>
            path === sealPath ? Effect.fail(denied) : real.stat(path),
        })
      );

      assert.equal(yield* blocked.version(ID).pipe(Effect.flip), denied);
      assert.deepEqual(
        yield* blocked.commit(ID, { out: undefined }).pipe(Effect.result),
        Result.fail(denied),
        "even a no-write commit must sample the store version"
      );
    })
  );
});

test("store version compares all three stat stamps by equality without reading record bytes", async () => {
  const { run, state } = fresh();
  const names = ["commit.json", "ledger.json", "seal.json"];

  await run(
    Effect.gen(function* stampEquality() {
      const real = yield* FileSystem.FileSystem;
      yield* real.makeDirectory(state, { recursive: true });
      const sample = yield* real.stat(state);
      const requests: string[] = [];
      let changed = "";

      const observed = yield* recordsWith(
        FileSystem.FileSystem.of({
          ...real,
          readFileString: () => Effect.die("version must not read a record"),
          stat: (path) =>
            Effect.sync(() => {
              const name = nodePath.basename(path);
              requests.push(name);

              return {
                ...sample,
                ino: Option.some(name === changed ? 17n : 9n),
                mtime: Option.some(new Date(1234)),
              };
            }),
        })
      );

      const original = yield* observed.version(ID);
      assert.deepEqual(requests.splice(0).toSorted(), names);
      assert.ok(sameVersion(original, yield* observed.version(ID)));

      for (const name of names) {
        changed = name;
        const different = yield* observed.version(ID);
        assert.equal(sameVersion(original, different), false, name);
        assert.equal(sameVersion(different, original), false, name);
      }
    })
  );
});

test("open stops at the first agreeing stamps and reads the optional ledger eagerly", async () => {
  const { review, run } = fresh();
  const sealPath = join(review, "seal.json");
  const ledgerPath = join(review, "ledger.json");
  const sampled: string[] = [];

  await run(
    Effect.gen(function* stable() {
      const st = yield* Records;
      yield* st.create(ID, st.save(g0));
      const real = yield* FileSystem.FileSystem;

      const observed = yield* recordsWith(
        FileSystem.FileSystem.of({
          ...real,
          readFileString: (path, encoding) =>
            Effect.suspend(() => {
              if (path === sealPath || path === ledgerPath) {
                sampled.push(nodePath.basename(path));
              }

              return real.readFileString(path, encoding);
            }),
          stat: (path) =>
            Effect.suspend(() => {
              if (path === sealPath) {
                sampled.push("version");
              }

              return real.stat(path);
            }),
        })
      );

      const opened = yield* observed.open(ID);
      assert.deepEqual(sampled, [
        "version",
        "seal.json",
        "ledger.json",
        "version",
      ]);
      assert.deepEqual(opened.ledger, emptyLedger);
      assert.equal(opened.seal.id, ID);
      assert.ok(sameVersion(opened.version, yield* observed.version(ID)));
    })
  );
});

test("open returns the third read and its after-stamps when every attempt races a write", async () => {
  const { review, run } = fresh();
  const sealPath = join(review, "seal.json");
  const encode = Schema.encodeSync(SealJson);
  const observed = [g0, g1, g2].map((seal) => encode(seal));

  await run(
    Effect.gen(function* racing() {
      const store = yield* Records;
      yield* store.create(ID, store.saveBoth(g0, fixtureLedger));
      const real = yield* FileSystem.FileSystem;
      let samples = 0;
      let reads = 0;

      const racingStore = yield* recordsWith(
        FileSystem.FileSystem.of({
          ...real,
          readFileString: (path, encoding) =>
            path === sealPath
              ? Effect.sync(() => {
                  const text = observed[reads] ?? "";
                  reads += 1;

                  return text;
                })
              : real.readFileString(path, encoding),
          stat: (path) =>
            real.stat(path).pipe(
              Effect.map((info) => {
                if (path !== sealPath) {
                  return info;
                }

                samples += 1;

                return { ...info, ino: Option.some(BigInt(samples)) };
              })
            ),
        })
      );

      const opened = yield* racingStore.open(ID);
      assert.equal(reads, 3);
      assert.equal(samples, 6);
      assert.equal(opened.seal.gen, 2);
      assert.equal(opened.version.seal?.ino, "6");
    })
  );
});
