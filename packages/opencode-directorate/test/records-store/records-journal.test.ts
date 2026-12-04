import { afterEach, test } from "bun:test";
// The pair journal: commit.json is the pair's commit point. A first commit that reached it survives a failing create,
// reads take an unsettled pair from it, and the next single-file write finishes it before writing beside it.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  Cause,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Schema,
} from "effect";
import { badArgument, systemError } from "effect/PlatformError";

import { Ledger, LedgerJson } from "../../src/feature/ledger/entry.ts";
import { ReportPublication } from "../../src/records/publication.ts";
import { Records, sameVersion } from "../../src/records/repository.ts";
import { StateRoot } from "../../src/records/state-root.ts";
import { Seal, SealJson } from "../../src/seal/record.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { expectWarnings, runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

const { existsSync, mkdtempSync, readFileSync } = fs;
const { join } = nodePath;

const ID = SealIdSchema.make("directorate-20260101000000-abcdef");

/** The real records layer over a fresh temporary directory. */
const fresh = () => {
  const dir = mkdtempSync(join(tmpdir(), "directorate-journal-"));
  const state = join(dir, "state");

  const layer = Records.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        NodeFileSystem.layer,
        NodePath.layer,
        Layer.succeed(StateRoot, state)
      )
    )
  );

  return {
    review: join(state, ID),
    run: <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof layer>>) =>
      runPromise(effect.pipe(Effect.provide(layer))),
  };
};

/** A separate reader or writer on the same store, with its own filesystem. */
const recordsWith = (files: FileSystem.FileSystem) =>
  Records.pipe(
    Effect.provide(Layer.fresh(Records.layer)),
    Effect.provideService(FileSystem.FileSystem, files)
  );

/** All canonical write destinations plus journal retirement, independent of replay order. */
const STOPS = ["ledger.json", "seal.json", "commit.json"] as const;

/** Fail a replacement or journal retirement at the filesystem boundary. */
const stoppingAt = (stop: (typeof STOPS)[number] | "journal publication") =>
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
        stop !== "commit.json" &&
        nodePath.basename(to) ===
          (stop === "journal publication" ? "commit.json" : stop)
          ? Effect.fail(injected)
          : real.rename(from, to),
    });
  });

const fixtureLedger = Schema.decodeSync(LedgerJson)(
  readFileSync(new URL("../stored/ledger.json", import.meta.url), "utf-8")
);

const emptyLedger = Ledger.make({ entries: [], notes: [] });

const ledgerForGeneration = (gen: number) =>
  gen % 2 === 0 ? emptyLedger : fixtureLedger;

const sealTemplate = Schema.decodeSync(SealJson)(
  readFileSync(new URL("../stored/seal.json", import.meta.url), "utf-8")
).withProtocol({ directive: undefined, reportedAt: undefined });

const g0 = Seal.make({ ...sealTemplate, gen: 0, id: ID });
const g1 = Seal.make({ ...sealTemplate, gen: 1, id: ID });
const g2 = Seal.make({ ...sealTemplate, gen: 2, id: ID });

const ledgerFile = (review: string) =>
  Schema.decodeSync(LedgerJson)(
    readFileSync(join(review, "ledger.json"), "utf-8")
  );

const sealFile = (review: string) =>
  Schema.decodeSync(SealJson)(readFileSync(join(review, "seal.json"), "utf-8"));

test("a first commit that wrote its journal survives a failing create, and reads take the pair from the journal", async () => {
  const { review, run } = fresh();

  expectWarnings(/finishing the pair commit of \S+: [\s\S]*injected stop/u);

  const opened = await run(
    Effect.gen(function* created() {
      const stopped = yield* recordsWith(yield* stoppingAt("seal.json"));

      // The journal lands, but the canonical seal never does before the creating body fails.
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
  const seal = Seal.make({ ...g1 });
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

test("if publishing the journal fails, a reader still sees the entire previous pair", async () => {
  const { review, run } = fresh();

  await run(
    Effect.gen(function* beforeCommit() {
      const store = yield* Records;
      yield* store.create(ID, store.saveBoth(g0, emptyLedger));

      const stopped = yield* recordsWith(
        yield* stoppingAt("journal publication")
      );

      const failure = yield* stopped
        .saveBoth(g1, fixtureLedger)
        .pipe(Effect.flip);

      assert.match(failure.message, /injected stop at journal publication/u);
    })
  );

  assert.equal(existsSync(join(review, "commit.json")), false);
  await run(
    Records.use((store) =>
      store.open(ID).pipe(
        Effect.tap(({ seal, ledger }) =>
          Effect.sync(() => {
            assert.equal(seal.gen, 0, "the uncommitted seal is not visible");
            assert.deepEqual(
              ledger,
              emptyLedger,
              "the uncommitted ledger is not visible"
            );
          })
        )
      )
    )
  );
});

for (const stop of STOPS) {
  test(`a pair commit stopped at ${stop} reads as the new pair and is finished by the next single-file write`, async () => {
    const { review, run } = fresh();

    expectWarnings(/finishing the pair commit of \S+: [\s\S]*injected stop/u);

    await run(
      Effect.gen(function* stopped() {
        const writer = yield* Records;
        yield* writer.create(ID, writer.saveBoth(g0, emptyLedger));

        const st = yield* recordsWith(yield* FileSystem.FileSystem);
        const beforeVersion = yield* st.version(ID);

        yield* (yield* recordsWith(yield* stoppingAt(stop))).saveBoth(
          g1,
          fixtureLedger
        );
        const afterVersion = yield* st.version(ID);
        assert.ok(
          !sameVersion(beforeVersion, afterVersion),
          "the journal commit invalidates the reader's cached version"
        );

        const opened = yield* st.open(ID);
        assert.equal(
          opened.seal.gen,
          1,
          "the committed seal is visible during recovery"
        );
        assert.deepEqual(
          opened.ledger,
          fixtureLedger,
          "the committed ledger is visible during recovery"
        );
        assert.ok(sameVersion(opened.version, afterVersion));
      })
    );

    assert.equal(existsSync(join(review, "commit.json")), true);

    // The next writer saves the seal alone: the journal is finished first, so the ledger is the journal's.
    await run(Records.use((st) => st.save(g2)));

    assert.equal(existsSync(join(review, "commit.json")), false);
    assert.equal(sealFile(review).gen, 2);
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

test("filing finishes a pending pair before publishing the report and keeps the marker until acknowledgement", async () => {
  const { review, run } = fresh();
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

      const publication = yield* ReportPublication;
      const missing = `${ID} was reported, but its report file is missing.`;
      assert.equal(yield* publication.readReport(ID), missing);
      assert.deepEqual(yield* publication.owedEpilogues, []);

      yield* Effect.gen(function* blockedPublication() {
        const blocked = yield* ReportPublication;

        const failure = yield* blocked
          .publish(reported, text)
          .pipe(Effect.flip);

        assert.match(failure.message, /injected stop at seal\.json/u);
        assert.equal(
          yield* blocked.readReport(ID),
          missing,
          "a report did not escape while the pair could not be recovered"
        );
        assert.deepEqual(yield* blocked.owedEpilogues, []);
      }).pipe(
        Effect.provide(Layer.fresh(Records.layer)),
        Effect.provideService(
          FileSystem.FileSystem,
          yield* stoppingAt("seal.json")
        )
      );

      yield* publication.publish(reported, text);
      assert.equal(yield* publication.readReport(ID), text);
      assert.equal(existsSync(join(review, "commit.json")), false);
      assert.equal(
        readFileSync(join(review, "seal.json"), "utf-8"),
        yield* Schema.encodeEffect(SealJson)(reported)
      );
      assert.deepEqual(ledgerFile(review), fixtureLedger);
      assert.deepEqual(yield* publication.owedEpilogues, [ID]);
      yield* publication.epilogueDone(ID);
      assert.deepEqual(yield* publication.owedEpilogues, []);
      assert.equal(yield* publication.readReport(ID), text);
    })
  );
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

      const ledgerOnly = yield* st.commit(ID, {
        ledger: fixtureLedger,
        out: undefined,
      });

      const afterLedger = yield* st.open(ID);
      assert.equal(afterLedger.seal.gen, g0.gen);
      assert.deepEqual(afterLedger.ledger, fixtureLedger);
      assert.ok(sameVersion(ledgerOnly, afterLedger.version));

      const sealOnly = yield* st.commit(ID, { out: undefined, seal: g1 });

      const afterSeal = yield* st.open(ID);
      assert.equal(afterSeal.seal.gen, g1.gen);
      assert.deepEqual(afterSeal.ledger, fixtureLedger);
      assert.ok(sameVersion(sealOnly, afterSeal.version));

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
        ledgerOnly: !sameVersion(start, ledgerOnly),
        pair: !sameVersion(sealOnly, pair),
        sealOnly: !sameVersion(ledgerOnly, sealOnly),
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
  assert.equal(sealFile(review).gen, 2);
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

test("version distinguishes a missing file, unreported mtime and other stat failures", async () => {
  const { review, run } = fresh();
  const sealPath = join(review, "seal.json");

  const StatDenied = Schema.TaggedStruct("PermissionDenied", {
    method: Schema.String,
    module: Schema.String,
    pathOrDescriptor: Schema.String,
  });

  const denied = systemError(
    StatDenied.make({
      method: "stat",
      module: "FileSystem",
      pathOrDescriptor: sealPath,
    })
  );

  await run(
    Effect.gen(function* versions() {
      const store = yield* Records;
      const missing = yield* store.version(ID);

      yield* store.create(ID, store.save(g0));
      const reported = yield* store.version(ID);
      const real = yield* FileSystem.FileSystem;

      const unreported = yield* recordsWith(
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

      const observed = yield* unreported.version(ID);

      assert.ok(
        !sameVersion(observed, missing),
        "a file without mtime is still distinct from an absent file"
      );
      assert.ok(
        !sameVersion(observed, reported),
        "losing mtime invalidates the previously observed version"
      );
      assert.ok(sameVersion(observed, yield* unreported.version(ID)));

      const blocked = yield* recordsWith(
        FileSystem.FileSystem.of({
          ...real,
          stat: (path) =>
            path === sealPath ? Effect.fail(denied) : real.stat(path),
        })
      );

      assert.equal(yield* Effect.flip(blocked.version(ID)), denied);
      assert.equal(
        yield* Effect.flip(blocked.commit(ID, { out: undefined })),
        denied,
        "even a no-write commit must sample the store version"
      );
    })
  );
});

test("the version detects a seal change that keeps the file's size", async () => {
  const { run } = fresh();

  const same = await run(
    Effect.gen(function* versions() {
      const st = yield* Records;
      yield* st.create(ID, st.save(g0));
      const first = yield* st.version(ID);
      const again = yield* st.version(ID);

      yield* st.save(g1);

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
  const other = Seal.make({ ...g2, id: embedded });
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
      })
    )
  );
});

test("open returns an empty ledger and a current version when only the seal exists", async () => {
  const { run } = fresh();

  await run(
    Effect.gen(function* stable() {
      const st = yield* Records;
      yield* st.create(ID, st.save(g0));
      const opened = yield* st.open(ID);
      assert.deepEqual(opened.ledger, emptyLedger);
      assert.equal(opened.seal.id, ID);
      assert.ok(sameVersion(opened.version, yield* st.version(ID)));
    })
  );
});

test("open returns the new pair and its version when a write lands during the read", async () => {
  const { review, run } = fresh();
  const sealPath = join(review, "seal.json");

  await run(
    Effect.gen(function* racing() {
      const store = yield* Records;
      yield* store.create(ID, store.saveBoth(g0, emptyLedger));
      const real = yield* FileSystem.FileSystem;
      let written = false;

      const racingStore = yield* recordsWith(
        FileSystem.FileSystem.of({
          ...real,
          readFileString: (path, encoding) =>
            real.readFileString(path, encoding).pipe(
              Effect.tap(() => {
                if (path !== sealPath || written) {
                  return Effect.void;
                }

                written = true;

                return store.saveBoth(g1, fixtureLedger);
              })
            ),
        })
      );

      const opened = yield* racingStore.open(ID);
      assert.equal(written, true, "the write raced the read");
      assert.equal(opened.seal.gen, 1);
      assert.deepEqual(opened.ledger, fixtureLedger);
      assert.ok(sameVersion(opened.version, yield* store.version(ID)));
    })
  );
});

test("open makes progress while commits keep landing during the read", async () => {
  const { review, run } = fresh();
  const ledgerPath = join(review, "ledger.json");
  const availableWrites = 12;

  await run(
    Effect.gen(function* sustainedWrites() {
      const writer = yield* Records;
      yield* writer.create(ID, writer.saveBoth(g0, emptyLedger));
      const real = yield* FileSystem.FileSystem;
      let commits = 0;

      const reader = yield* recordsWith(
        FileSystem.FileSystem.of({
          ...real,
          readFileString: (path, encoding) =>
            real.readFileString(path, encoding).pipe(
              Effect.tap(() => {
                if (path !== ledgerPath || commits === availableWrites) {
                  return Effect.void;
                }

                // Let each attempt read a pair, then advance it before the version check.
                commits += 1;

                return writer.saveBoth(
                  Seal.make({ ...g0, gen: commits }),
                  ledgerForGeneration(commits)
                );
              })
            ),
        })
      );

      const opened = yield* reader.open(ID);
      assert.ok(commits > 1, "multiple commits raced the same open");
      assert.ok(
        commits < availableWrites,
        "open did not wait for writes to stop"
      );
      assert.deepEqual(opened.ledger, ledgerForGeneration(opened.seal.gen));
    })
  );
});
