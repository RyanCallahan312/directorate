import { afterEach, test } from "bun:test";
// The pair journal: commit.json is the pair's commit point. A first commit that reached it survives a failing create,
// reads take an unsettled pair from it, and the next single-file write finishes it before writing beside it.
import assert from "node:assert/strict";

import {
  Struct,
  Cause,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  Result,
  Schema,
} from "effect";
import { badArgument, systemError } from "effect/PlatformError";

import { Ledger, LedgerJson } from "../../src/ledger/entry.ts";
import { ReportReader } from "../../src/records/publication.ts";
import {
  RecordChanged,
  RecordDamaged,
} from "../../src/records/record-errors.ts";
import { Records, sameVersion } from "../../src/records/repository.ts";
import { StateRoot } from "../../src/records/state-root.ts";
import { Seal, SealJson } from "../../src/seal/record.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import {
  makeScratchDir,
  readText,
  scopedTest,
  writeText,
} from "../effect-test.ts";
import { expectWarnings, verifyLogs } from "../logs.ts";
import { recordFixture, withRecordFixture } from "../record-fixture.ts";
import storedLedger from "../stored/ledger.json" with { type: "json" };
import storedSeal from "../stored/seal.v2.json" with { type: "json" };

afterEach(verifyLogs);

const ID = SealIdSchema.make("directorate-20260101000000-abcdef");

/** The real records layer over a fresh temporary directory. */
const fresh = Effect.gen(function* freshRecords() {
  const { join } = yield* Path.Path;
  const dir = yield* makeScratchDir("directorate-journal-");
  const state = join(dir, "state");

  const layer = Records.services.pipe(
    Layer.provideMerge(Layer.succeed(StateRoot, state))
  );

  return {
    review: join(state, ID),
    withRecords: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.provide(layer)),
  };
});

/** A separate reader or writer on the same store, with its own filesystem. */
const recordsWith = (files: FileSystem.FileSystem) =>
  recordFixture.pipe(
    Effect.provide(Layer.fresh(Records.services)),
    Effect.provideService(FileSystem.FileSystem, files)
  );

/** All canonical write destinations plus journal retirement, independent of replay order. */
const STOPS = ["ledger.json", "seal.json", "commit.json"] as const;

/** Fail a replacement or journal retirement at the filesystem boundary. */
const stoppingAt = Effect.fnUntraced(function* stopping(
  stop: (typeof STOPS)[number] | "journal publication"
) {
  const real = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;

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
      paths.basename(to) ===
        (stop === "journal publication" ? "commit.json" : stop)
        ? Effect.fail(injected)
        : real.rename(from, to),
  });
});

const fixtureLedger = Schema.decodeUnknownSync(Ledger)(storedLedger);

const emptyLedger = Ledger.make({ entries: [], notes: [] });

const ledgerForGeneration = (gen: number) =>
  gen % 2 === 0 ? emptyLedger : fixtureLedger;

const sealTemplate = Schema.decodeUnknownSync(Seal)(storedSeal).withProtocol({
  directive: undefined,
  reportedAt: undefined,
});

const g0 = Seal.make(Struct.assign(sealTemplate, { gen: 0, id: ID }));
const g1 = Seal.make(Struct.assign(sealTemplate, { gen: 1, id: ID }));
const g2 = Seal.make(Struct.assign(sealTemplate, { gen: 2, id: ID }));

const ledgerFile = Effect.fnUntraced(function* ledgerFile(review: string) {
  const { join } = yield* Path.Path;
  const text = yield* readText(join(review, "ledger.json"));

  return yield* Schema.decodeEffect(LedgerJson)(text);
});

const sealFile = Effect.fnUntraced(function* sealFile(review: string) {
  const { join } = yield* Path.Path;
  const text = yield* readText(join(review, "seal.json"));

  return yield* Schema.decodeEffect(SealJson)(text);
});

test(
  "a first commit that wrote its journal survives a failing create, and reads take the pair from the journal",
  scopedTest(function* readCommittedCreate() {
    const { review, withRecords } = yield* fresh;
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;

    expectWarnings(/finishing the pair commit of \S+: [\s\S]*injected stop/u);

    const opened = yield* withRecords(
      Effect.gen(function* created() {
        const stopped = yield* recordsWith(yield* stoppingAt("seal.json"));

        // The journal lands, but the canonical seal never does before the creating body fails.
        const failed = yield* stopped
          .create(
            ID,
            stopped
              .commit(g0.id, {
                ledger: fixtureLedger,
                seal: g0,
                out: undefined,
              })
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

    assert.equal(yield* fs.exists(join(review, "commit.json")), true);
    assert.equal(yield* fs.exists(join(review, "seal.json")), false);
    assert.deepEqual(opened, { entries: fixtureLedger.entries.length, gen: 0 });
  })
);

test(
  "a create that fails before committing anything removes the directory",
  scopedTest(function* removeUncommittedCreate() {
    const { review, withRecords } = yield* fresh;
    const fs = yield* FileSystem.FileSystem;

    yield* withRecords(
      withRecordFixture((st) =>
        st.create(ID, Effect.fail("capture failed")).pipe(Effect.flip)
      )
    );

    assert.equal(yield* fs.exists(review), false);
  })
);

test(
  "invalid in-memory seals and ledgers defect before any stored document is replaced",
  scopedTest(function* rejectInvalidEncoding() {
    const { review, withRecords } = yield* fresh;
    const seal = Seal.make(Struct.assign(g1, {}));
    const badLedger = Ledger.make({ entries: [], notes: [] });

    yield* withRecords(
      Effect.gen(function* encoding() {
        const store = yield* recordFixture;
        const files = yield* FileSystem.FileSystem;
        const paths = yield* Path.Path;
        yield* store.create(
          ID,
          store.commit(g0.id, { ledger: emptyLedger, seal: g0, out: undefined })
        );
        const sealPath = paths.join(review, "seal.json");
        const ledgerPath = paths.join(review, "ledger.json");
        const beforeSeal = yield* files.readFileString(sealPath);
        const beforeLedger = yield* files.readFileString(ledgerPath);
        Object.defineProperty(seal, "gen", { value: "not a number" });
        Object.defineProperty(badLedger, "entries", { value: "not a list" });

        for (const write of [
          store.commit(seal.id, { seal, out: undefined }),
          store.commit(seal.id, { ledger: emptyLedger, seal, out: undefined }),
          store.commit(ID, { ledger: badLedger, out: undefined }),
          store.commit(g0.id, { ledger: badLedger, seal: g0, out: undefined }),
        ]) {
          const exit = yield* Effect.exit(write);
          assert.ok(
            Exit.isFailure(exit) && Cause.hasDies(exit.cause),
            "invalid encoding must defect"
          );
          assert.equal(
            yield* files.exists(paths.join(review, "commit.json")),
            false
          );
          assert.equal(yield* files.readFileString(sealPath), beforeSeal);
          assert.equal(yield* files.readFileString(ledgerPath), beforeLedger);
        }
      })
    );
  })
);

test(
  "if publishing the journal fails, a reader still sees the entire previous pair",
  scopedTest(function* readPreviousPair() {
    const { review, withRecords } = yield* fresh;
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;

    yield* withRecords(
      Effect.gen(function* beforeCommit() {
        const store = yield* recordFixture;
        yield* store.create(
          ID,
          store.commit(g0.id, { ledger: emptyLedger, seal: g0, out: undefined })
        );

        const stopped = yield* recordsWith(
          yield* stoppingAt("journal publication")
        );

        const failure = yield* stopped
          .commit(g1.id, { ledger: fixtureLedger, seal: g1, out: undefined })
          .pipe(Effect.flip);

        assert.match(failure.message, /injected stop at journal publication/u);
      })
    );

    assert.equal(yield* fs.exists(join(review, "commit.json")), false);
    yield* withRecords(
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
  })
);

for (const stop of STOPS) {
  test(
    `a pair commit stopped at ${stop} reads as the new pair and is finished by the next single-file write`,
    scopedTest(function* finishPairCommit() {
      const { review, withRecords } = yield* fresh;
      const { join } = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;

      expectWarnings(/finishing the pair commit of \S+: [\s\S]*injected stop/u);

      yield* withRecords(
        Effect.gen(function* stopped() {
          const writer = yield* recordFixture;
          yield* writer.create(
            ID,
            writer.commit(g0.id, {
              ledger: emptyLedger,
              seal: g0,
              out: undefined,
            })
          );

          const st = yield* recordsWith(yield* FileSystem.FileSystem);
          const beforeVersion = yield* st.version(ID);

          yield* (yield* recordsWith(yield* stoppingAt(stop))).commit(g1.id, {
            ledger: fixtureLedger,
            seal: g1,
            out: undefined,
          });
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

      assert.equal(yield* fs.exists(join(review, "commit.json")), true);

      // The next writer saves the seal alone: the journal is finished first, so the ledger is the journal's.
      yield* withRecords(
        withRecordFixture((st) =>
          st.commit(g2.id, { seal: g2, out: undefined })
        )
      );

      assert.equal(yield* fs.exists(join(review, "commit.json")), false);
      assert.equal((yield* sealFile(review)).gen, 2);
      assert.deepEqual(yield* ledgerFile(review), fixtureLedger);
    })
  );
}

test(
  "a ledger saved alone after an unsettled journal is neither shadowed nor undone by it",
  scopedTest(function* preserveStandaloneLedger() {
    const { review, withRecords } = yield* fresh;
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;

    expectWarnings(/finishing the pair commit of \S+: [\s\S]*injected stop/u);

    const after = yield* withRecords(
      Effect.gen(function* single() {
        const st = yield* recordFixture;
        yield* st.create(
          ID,
          st.commit(g0.id, { ledger: emptyLedger, seal: g0, out: undefined })
        );
        yield* (yield* recordsWith(yield* stoppingAt("ledger.json"))).commit(
          g1.id,
          { ledger: fixtureLedger, seal: g1, out: undefined }
        );

        yield* st.commit(ID, { ledger: emptyLedger, out: undefined });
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
    assert.equal(yield* fs.exists(join(review, "commit.json")), false);
    assert.deepEqual(yield* ledgerFile(review), emptyLedger);
  })
);

test(
  "filing finishes a pending pair before publishing the report",
  scopedTest(function* fileAfterSettling() {
    const { review, withRecords } = yield* fresh;
    const text = "# Final Directive\n";
    const reported = g2.withProtocol({ reportedAt: DateTime.makeUnsafe(42) });

    expectWarnings(/finishing the pair commit of \S+: [\s\S]*injected stop/u);

    yield* withRecords(
      Effect.gen(function* filing() {
        const st = yield* recordFixture;
        const files = yield* FileSystem.FileSystem;
        const paths = yield* Path.Path;
        yield* st.create(
          ID,
          st.commit(g0.id, { ledger: emptyLedger, seal: g0, out: undefined })
        );
        yield* (yield* recordsWith(yield* stoppingAt("seal.json"))).commit(
          g1.id,
          { ledger: fixtureLedger, seal: g1, out: undefined }
        );

        const reports = yield* ReportReader;
        const revision = { out: undefined, report: text, seal: reported };
        const missing = `${ID} was reported, but its report file is missing.`;
        assert.equal(yield* reports.readReport(ID), missing);

        yield* Effect.gen(function* blockedPublication() {
          const blocked = yield* recordFixture;
          const blockedReader = yield* ReportReader;

          const failure = yield* blocked.commit(ID, revision).pipe(Effect.flip);

          assert.match(failure.message, /injected stop at seal\.json/u);
          assert.equal(
            yield* blockedReader.readReport(ID),
            missing,
            "a report did not escape while the pair could not be recovered"
          );
        }).pipe(
          Effect.provide(Layer.fresh(Records.services)),
          Effect.provideService(
            FileSystem.FileSystem,
            yield* stoppingAt("seal.json")
          )
        );

        yield* st.commit(ID, revision);
        assert.equal(yield* reports.readReport(ID), text);
        assert.equal(
          yield* files.exists(paths.join(review, "commit.json")),
          false
        );
        assert.equal(
          yield* files.readFileString(paths.join(review, "seal.json")),
          yield* Schema.encodeEffect(SealJson)(reported)
        );
        assert.deepEqual(yield* ledgerFile(review), fixtureLedger);
        assert.equal(
          yield* files.exists(paths.join(review, "epilogue.owed")),
          false
        );
      })
    );
  })
);

test(
  "interrupting a started revision commit leaves its completed single-file write on disk",
  { timeout: 10_000 },
  scopedTest(function* interruptRevision() {
    const { review, withRecords } = yield* fresh;
    const { join } = yield* Path.Path;
    const sealPath = join(review, "seal.json");

    yield* withRecords(
      Effect.gen(function* interruptedCommit() {
        const records = yield* recordFixture;
        yield* records.create(
          ID,
          records.commit(g0.id, {
            ledger: fixtureLedger,
            seal: g0,
            out: undefined,
          })
        );
        const real = yield* FileSystem.FileSystem;
        const entered = yield* Deferred.make<true>();
        const proceed = yield* Deferred.make<true>();

        const writer = yield* recordsWith(
          FileSystem.FileSystem.of({
            ...real,
            rename: (from, to) =>
              to === sealPath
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
        assert.deepEqual(yield* ledgerFile(review), fixtureLedger);
      })
    );
  })
);

test(
  "commit writes what a revision changed by the door's rule and returns the version after it",
  scopedTest(function* commitVersions() {
    const { review, withRecords } = yield* fresh;
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;

    const seen = yield* withRecords(
      Effect.gen(function* committing() {
        const st = yield* recordFixture;
        yield* st.create(
          ID,
          st.commit(g0.id, { ledger: emptyLedger, seal: g0, out: undefined })
        );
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
    assert.equal(yield* readText(join(review, "report.md")), "# Directive\n");
    assert.equal((yield* sealFile(review)).gen, 2);
    assert.deepEqual(yield* ledgerFile(review), emptyLedger);

    if (process.platform !== "win32") {
      for (const name of ["seal.json", "ledger.json", "report.md"]) {
        assert.equal(
          (yield* fs.stat(join(review, name))).mode % 0o100,
          0,
          `${name} is private`
        );
      }
    }
  })
);

test(
  "version distinguishes a missing file, unreported mtime and other stat failures",
  scopedTest(function* distinguishStatOutcomes() {
    const { review, withRecords } = yield* fresh;
    const { join } = yield* Path.Path;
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

    yield* withRecords(
      Effect.gen(function* versions() {
        const store = yield* recordFixture;
        const missing = yield* store.version(ID);

        yield* store.create(
          ID,
          store.commit(g0.id, { seal: g0, out: undefined })
        );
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
  })
);

test(
  "the version detects a seal change that keeps the file's size",
  scopedTest(function* detectSameSizeRewrite() {
    const { withRecords } = yield* fresh;

    const same = yield* withRecords(
      Effect.gen(function* versions() {
        const st = yield* recordFixture;
        yield* st.create(ID, st.commit(g0.id, { seal: g0, out: undefined }));
        const first = yield* st.version(ID);
        const again = yield* st.version(ID);

        yield* st.commit(g1.id, { seal: g1, out: undefined });

        return {
          rewritten: sameVersion(first, yield* st.version(ID)),
          stable: sameVersion(first, again),
        };
      })
    );

    assert.deepEqual(same, { rewritten: false, stable: true });
  })
);

test(
  "load and open reject a seal whose embedded ID differs from its directory",
  scopedTest(function* rejectMismatchedId() {
    const { review, withRecords } = yield* fresh;
    const { join } = yield* Path.Path;
    const embedded = SealIdSchema.make("directorate-20260101000000-fedcba");
    const other = Seal.make(Struct.assign(g2, { id: embedded }));
    const text = Schema.encodeSync(SealJson)(other);

    yield* withRecords(
      withRecordFixture((store) =>
        store.create(
          ID,
          store.commit(g0.id, {
            ledger: fixtureLedger,
            seal: g0,
            out: undefined,
          })
        )
      )
    );
    yield* writeText(join(review, "seal.json"), text);

    yield* withRecords(
      Records.use((store) =>
        Effect.gen(function* read() {
          const expected = `Seal ${embedded} does not match directory ${ID}`;
          const loadError = yield* store.load(ID).pipe(Effect.flip);
          const openError = yield* store.open(ID).pipe(Effect.flip);
          assert.ok(Schema.is(RecordDamaged)(loadError));
          assert.ok(Schema.is(RecordDamaged)(openError));
          assert.equal(loadError.id, ID);
          assert.equal(openError.id, ID);
          assert.equal(loadError.message, expected);
          assert.equal(openError.message, expected);
        })
      )
    );
  })
);

test(
  "open returns an empty ledger and a current version when only the seal exists",
  scopedTest(function* openWithoutLedger() {
    const { withRecords } = yield* fresh;

    yield* withRecords(
      Effect.gen(function* stable() {
        const st = yield* recordFixture;
        yield* st.create(ID, st.commit(g0.id, { seal: g0, out: undefined }));
        const opened = yield* st.open(ID);
        assert.deepEqual(opened.ledger, emptyLedger);
        assert.equal(opened.seal.id, ID);
        assert.ok(sameVersion(opened.version, yield* st.version(ID)));
      })
    );
  })
);

test(
  "open returns the new pair and its version when a write lands during the read",
  scopedTest(function* openDuringWrite() {
    const { review, withRecords } = yield* fresh;
    const { join } = yield* Path.Path;
    const sealPath = join(review, "seal.json");

    yield* withRecords(
      Effect.gen(function* racing() {
        const store = yield* recordFixture;
        yield* store.create(
          ID,
          store.commit(g0.id, { ledger: emptyLedger, seal: g0, out: undefined })
        );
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

                  return store
                    .commit(g1.id, {
                      ledger: fixtureLedger,
                      seal: g1,
                      out: undefined,
                    })
                    .pipe(Effect.orDie);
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
  })
);

test(
  "open makes progress while commits keep landing during the read",
  scopedTest(function* openDuringCommits() {
    const { review, withRecords } = yield* fresh;
    const { join } = yield* Path.Path;
    const ledgerPath = join(review, "ledger.json");
    const racingWrites = 2;

    yield* withRecords(
      Effect.gen(function* sustainedWrites() {
        const writer = yield* recordFixture;
        yield* writer.create(
          ID,
          writer.commit(g0.id, {
            ledger: emptyLedger,
            seal: g0,
            out: undefined,
          })
        );
        const real = yield* FileSystem.FileSystem;
        let commits = 0;

        const reader = yield* recordsWith(
          FileSystem.FileSystem.of({
            ...real,
            readFileString: (path, encoding) =>
              real.readFileString(path, encoding).pipe(
                Effect.tap(() => {
                  if (path !== ledgerPath || commits === racingWrites) {
                    return Effect.void;
                  }

                  // Advance generation after each pair read on the first two attempts, then let attempt 3 settle.
                  commits += 1;

                  return writer
                    .commit(ID, {
                      ledger: ledgerForGeneration(commits),
                      seal: Seal.make(Struct.assign(g0, { gen: commits })),
                      out: undefined,
                    })
                    .pipe(Effect.orDie);
                })
              ),
          })
        );

        const opened = yield* reader.open(ID);
        assert.equal(
          commits,
          racingWrites,
          "multiple commits raced the same open"
        );
        assert.equal(opened.seal.gen, racingWrites);
        assert.deepEqual(opened.ledger, ledgerForGeneration(opened.seal.gen));
        assert.ok(sameVersion(opened.version, yield* writer.version(ID)));
      })
    );
  })
);

test(
  "[case:open-retry-exhaustion] open fails with RecordChanged after 3 attempts when writes land between seal and ledger reads on every attempt",
  scopedTest(function* exhaustReadRetries() {
    const { review, withRecords } = yield* fresh;
    const { join } = yield* Path.Path;
    const sealPath = join(review, "seal.json");
    const journalPath = join(review, "commit.json");
    const availableWrites = 12;

    yield* withRecords(
      Effect.gen(function* exhaustedRetries() {
        const writer = yield* recordFixture;
        yield* writer.create(
          ID,
          writer.commit(g0.id, {
            ledger: emptyLedger,
            seal: g0,
            out: undefined,
          })
        );
        const real = yield* FileSystem.FileSystem;
        let commits = 0;
        let racing = true;

        const reader = yield* recordsWith(
          FileSystem.FileSystem.of({
            ...real,
            readFileString: (path, encoding) =>
              real.readFileString(path, encoding).pipe(
                Effect.tap(
                  Effect.fnUntraced(function* raceCommit() {
                    if (
                      !racing ||
                      path !== sealPath ||
                      commits === availableWrites
                    ) {
                      return;
                    }

                    assert.equal(
                      yield* real.exists(journalPath),
                      false,
                      "loose-file reads observe no pending journal"
                    );

                    // Commit the next generation between reading seal.json and ledger.json on every attempt.
                    commits += 1;

                    yield* writer
                      .commit(ID, {
                        ledger: ledgerForGeneration(commits),
                        seal: Seal.make(Struct.assign(g0, { gen: commits })),
                        out: undefined,
                      })
                      .pipe(Effect.orDie);
                  })
                )
              ),
          })
        );

        const outcome = yield* Effect.result(reader.open(ID));

        assert.ok(
          Result.isFailure(outcome),
          "[assert:mixed-generation-pair-refused] open refuses a mixed-generation pair after retry exhaustion"
        );
        assert.ok(
          Schema.is(RecordChanged)(outcome.failure),
          "open fails with RecordChanged on retry exhaustion"
        );
        assert.equal(outcome.failure.id, ID);
        assert.equal(outcome.failure.attempts, 3);
        assert.equal(
          commits,
          3,
          "[assert:open-attempt-bound] open stops at exactly 3 attempts without retrying past the bound"
        );

        // The failure is retryable once concurrent writes stop.
        racing = false;
        const retried = yield* reader.open(ID);
        assert.equal(retried.seal.gen, 3);
        assert.deepEqual(retried.ledger, ledgerForGeneration(3));
        assert.ok(sameVersion(retried.version, yield* writer.version(ID)));
      })
    );
  })
);
