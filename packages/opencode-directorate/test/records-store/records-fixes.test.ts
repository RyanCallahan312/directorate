import { afterEach, test } from "bun:test";
// Records persistence: settings saves pass a lock an older version left, export keeps to committed generations, a ledger
// and seal pair commits as one, and retention never removes a review another writer made current.
import assert from "node:assert/strict";

import {
  Clock,
  ConfigProvider,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Result,
  Schema,
} from "effect";
import { badArgument } from "effect/PlatformError";
import { TestClock } from "effect/testing";

import { platformLayer } from "../../src/composition.ts";
import { Dispatch } from "../../src/dispatch/run.ts";
import { Ledger, LedgerJson } from "../../src/ledger/entry.ts";
import { CallIdSchema, SessionIdSchema } from "../../src/platform/host-id.ts";
import { copyReview } from "../../src/records/export-copy.ts";
import {
  ActiveSeal,
  CaptureArtifacts,
  RecordDiscovery,
  Records,
  RecordSettlement,
  RecordCommit,
} from "../../src/records/records.ts";
import {
  diffName,
  generationOf,
  isRecordFile,
  replacer,
  snapshotName,
} from "../../src/records/repository.ts";
import { Region } from "../../src/seal/region.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { SettingsJson, profileSettings } from "../../src/settings/file.ts";
import { SettingsStore } from "../../src/settings/settings.ts";
import {
  makeScratchDir,
  readText,
  scopedTest,
  writeText,
  writeTree,
} from "../effect-test.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
import { expectWarnings, verifyLogs } from "../logs.ts";
import { recordFixture } from "../record-fixture.ts";
import storedLedger from "../stored/ledger.json" with { type: "json" };

afterEach(verifyLogs);

/** A platform storing seals, and the global settings file, under a fresh temporary directory. */
const fresh = Effect.gen(function* freshPlatform() {
  const { join } = yield* Path.Path;
  const dir = yield* makeScratchDir("directorate-records-");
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
    dir,
    withPlatform: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.provide(layer)),
    state,
  };
});

const ID = SealIdSchema.make("directorate-20260101000000-abcdef");
const DEAD_PID = 2 ** 22 + 1;

/** A Records instance over `fs`, separate from the platform's own. */
const recordsWith = (files: FileSystem.FileSystem) =>
  recordFixture.pipe(
    Effect.provide(Layer.fresh(Records.services)),
    Effect.provideService(FileSystem.FileSystem, files)
  );

const discoveryWith = (files: FileSystem.FileSystem) =>
  RecordDiscovery.pipe(
    Effect.provide(Layer.fresh(Records.services)),
    Effect.provideService(FileSystem.FileSystem, files)
  );

/** The platform's filesystem with `rename` failing for destinations whose name ends with `name`. */
const failingRename = Effect.fnUntraced(function* renameFailing(name: string) {
  const real = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;

  return FileSystem.FileSystem.of({
    ...real,
    rename: (from, to) =>
      to.endsWith(name)
        ? real.rename(from, paths.join(from, "missing", "nowhere"))
        : real.rename(from, to),
  });
});

/** An ActiveSeal whose reviews stand still at once and that says a review has a live writer when `claimed` does. */
const activeSeal = (claimed: (id: string) => boolean = () => false) =>
  ActiveSeal.of({
    active: () => Effect.undefined,
    claimed: (id) => Effect.sync(() => claimed(id)),
    directory: () => Effect.undefined,
    quiesced: (_, body) => body,
  });

/** Creates the review directory for a generation-zero seal. */
const sealed = Effect.fnUntraced(function* sealed(state: string) {
  const { join } = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(join(state, ID), { recursive: true });

  return bareSeal({ gen: 0, id: ID, postImage: "worktree" });
});

const fixtureLedger = Schema.decodeUnknownSync(Ledger)(storedLedger);

test(
  "a settings save is not held up by a lock an older version left, whose holder is gone or that is long stale",
  scopedTest(function* ignoreStaleLock() {
    const { dir, withPlatform } = yield* fresh;
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const at = join(dir, "directorate.json");
    const lock = `${at}.lock`;

    const write = (mode: "deep-audit" | "standard") =>
      withPlatform(
        SettingsStore.use((s) => s.write("global", dir, { mode })).pipe(
          Effect.timeout("5 seconds")
        )
      );

    // A lock left by a process that has exited.
    yield* writeText(
      join(lock, "holder"),
      JSON.stringify({
        at: yield* Clock.currentTimeMillis,
        pid: DEAD_PID,
        token: "x",
      })
    );
    yield* write("deep-audit");
    assert.match(yield* readText(at), /"deep-audit"/u);

    // A lock without a holder record, left long ago. Saves no longer take the lock, so it is left alone.
    yield* fs.remove(join(lock, "holder"));
    const old = new Date((yield* Clock.currentTimeMillis) - 60 * 60_000);
    yield* fs.utimes(lock, old, old);
    yield* write("standard");
    assert.equal(yield* fs.exists(lock), true);
    assert.match(yield* readText(at), /"standard"/u);
  })
);

test(
  "export copies only generations up to the committed one",
  scopedTest(function* copyCommittedGenerations() {
    const { withPlatform, state } = yield* fresh;
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const seal = yield* sealed(state);
    const review = join(state, ID);

    // Generation 0 is committed; a rejected refresh left generation 1's diff and snapshot behind.
    yield* writeTree(review, { "diff.patch": "g0", "diff.g1.patch": "g1" });
    yield* fs.makeDirectory(join(review, "snapshot"));
    yield* fs.makeDirectory(join(review, "snapshot.g1"));

    const staging = yield* makeScratchDir("directorate-export-");

    const out = yield* withPlatform(
      Effect.gen(function* exported() {
        const st = yield* RecordCommit;
        yield* st.commit(seal.id, {
          ledger: emptyLedger,
          seal,
          out: undefined,
        });

        return yield* copyReview(ID, staging).pipe(
          Effect.provideService(ActiveSeal, activeSeal())
        );
      })
    );

    assert.deepEqual(out.artifacts, [
      "seal/diff.patch",
      "seal/ledger.json",
      "seal/seal.json",
      "seal/snapshot",
    ]);
    assert.deepEqual(out.missingArtifacts, []);
    assert.equal(
      yield* fs.exists(join(staging, "seal", "diff.g1.patch")),
      false
    );
    assert.equal(yield* fs.exists(join(staging, "seal", "snapshot.g1")), false);
  })
);

test(
  "the export copy excludes journal and epilogue records even when present",
  scopedTest(function* skipInternalRecords() {
    const { withPlatform, state } = yield* fresh;
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const seal = yield* sealed(state);
    const records = join(state, ID);
    const staging = yield* makeScratchDir("directorate-export-");

    const out = yield* withPlatform(
      Effect.gen(function* copy() {
        const store = yield* RecordCommit;
        const files = yield* FileSystem.FileSystem;
        const paths = yield* Path.Path;
        yield* store.commit(seal.id, {
          ledger: emptyLedger,
          seal,
          out: undefined,
        });

        yield* files.writeFileString(paths.join(records, "epilogue.owed"), "");
        yield* files.writeFileString(
          paths.join(records, "commit.json"),
          JSON.stringify({
            ledger: yield* files.readFileString(
              paths.join(records, "ledger.json")
            ),
            seal: yield* files.readFileString(paths.join(records, "seal.json")),
          })
        );

        return yield* copyReview(ID, staging).pipe(
          Effect.provideService(ActiveSeal, activeSeal())
        );
      })
    );

    assert.deepEqual(out.artifacts, ["seal/ledger.json", "seal/seal.json"]);
    assert.deepEqual(
      (yield* fs.readDirectory(join(staging, "seal"))).toSorted(),
      ["ledger.json", "seal.json"]
    );
  })
);

test(
  "export includes owner histories and real readers once but never treats owner receipts as sessions",
  scopedTest(function* exportSessions() {
    const { dir, withPlatform } = yield* fresh;
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const staging = join(dir, "copy");
    yield* fs.makeDirectory(staging);
    const owner = SessionIdSchema.make("ses_owner");
    const former = SessionIdSchema.make("ses_former");
    const child = SessionIdSchema.make("ses_child");
    const reader = SessionIdSchema.make("ses_reader");
    const unlinked = CallIdSchema.make("call_unlinked");

    const launch = Dispatch.make({
      agent: "directorate_auditor",
      call: CallIdSchema.make("call_child"),
      prompt: "review",
      session: child,
      startedAt: DateTime.makeUnsafe(0),
      status: "running",
    });

    const seal = bareSeal({
      children: [
        launch,
        Dispatch.make({
          agent: launch.agent,
          call: unlinked,
          prompt: launch.prompt,
          startedAt: launch.startedAt,
          status: "launching",
        }),
      ],
      id: ID,
      ownerSession: owner,
      previousOwnerSessions: [former, owner],
      regions: [
        Region.make({
          file: "a.ts",
          id: "R1",
          newEnd: 2,
          newStart: 1,
          patchEnd: 2,
          patchStart: 1,
          readBy: ["owner", reader, child, former],
        }),
      ],
    });

    const result = yield* withPlatform(
      Effect.gen(function* copySessions() {
        const store = yield* recordFixture;
        yield* store.create(
          ID,
          store.commit(seal.id, { seal, out: undefined })
        );

        return yield* copyReview(ID, staging).pipe(
          Effect.provideService(ActiveSeal, activeSeal())
        );
      })
    );

    assert.deepEqual(result.sessionIds, [owner, former, child, reader]);
    assert.deepEqual(result.runsWithoutSession, [unlinked]);
  })
);

test(
  "copying a saved snapshot rejects symlinks instead of following them",
  scopedTest(function* rejectSnapshotSymlink() {
    const { withPlatform, state } = yield* fresh;
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const seal = yield* sealed(state);
    const records = join(state, ID);
    const staging = yield* makeScratchDir("directorate-export-");
    const snapshot = join(records, "snapshot");

    yield* fs.makeDirectory(snapshot);
    yield* fs.symlink(join(records, "ledger.json"), join(snapshot, "link"));

    const failure = yield* withPlatform(
      Effect.gen(function* copy() {
        const store = yield* RecordCommit;
        yield* store.commit(seal.id, {
          ledger: emptyLedger,
          seal,
          out: undefined,
        });

        return yield* copyReview(ID, staging).pipe(
          Effect.provideService(ActiveSeal, activeSeal()),
          Effect.result
        );
      })
    );

    assert.ok(Result.isFailure(failure), "copying a symlink must fail");
    assert.match(
      failure.failure.message,
      /Not a regular export artifact: .*\/link/u
    );
    assert.equal(
      yield* fs.exists(join(staging, "seal", "snapshot", "link")),
      false
    );
  })
);

test(
  "a ledger and seal pair whose seal.json replacement fails is saved, reads as the new pair, and settling finishes it",
  scopedTest(function* settleFailedReplacement() {
    const { withPlatform, state } = yield* fresh;
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const seal = yield* sealed(state);
    const next = bareSeal({ gen: 1, id: ID, postImage: "worktree" });
    const review = join(state, ID);

    expectWarnings(/finishing the pair commit of \S+: [\s\S]*rename/u);

    const reopened = yield* withPlatform(
      Effect.gen(function* stopped() {
        const paths = yield* Path.Path;
        const journal = paths.join(review, "commit.json");
        yield* (yield* RecordCommit).commit(seal.id, {
          ledger: emptyLedger,
          seal,
          out: undefined,
        });

        // The ledger is replaced, then replacing seal.json fails: commit.json already holds the pair, so the save succeeds.
        const failing = yield* recordsWith(yield* failingRename("seal.json"));
        yield* failing.commit(next.id, {
          ledger: fixtureLedger,
          seal: next,
          out: undefined,
        });

        // A new Records, as after a restart.
        const real = yield* FileSystem.FileSystem;
        let journalReads = 0;

        return yield* Effect.gen(function* reopen() {
          const st = yield* Records;
          const discovery = yield* RecordDiscovery;
          const entries = (yield* st.loadLedger(ID)).entries.length;
          const { gen } = yield* st.load(ID);
          const list = (yield* discovery.list()).map((s) => s.gen);

          assert.equal(
            journalReads,
            3,
            "all three reads used the injected filesystem"
          );

          return { entries, gen, list };
        }).pipe(
          Effect.provide(Layer.fresh(Records.services)),
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.FileSystem.of({
              ...real,
              readFileString: (file, encoding) =>
                Effect.suspend(() => {
                  if (file === journal) {
                    journalReads += 1;
                  }

                  return real.readFileString(file, encoding);
                }),
            })
          )
        );
      })
    );

    assert.equal(yield* fs.exists(join(review, "commit.json")), true);
    assert.deepEqual(reopened, {
      entries: fixtureLedger.entries.length,
      gen: 1,
      list: [1],
    });

    // Settling the review (as its next write or a copy of it does first) finishes the commit, leaving both files on the
    // new pair.
    yield* withPlatform(RecordSettlement.use((st) => st.settle(ID)));
    assert.equal(yield* fs.exists(join(review, "commit.json")), false);
    assert.match(yield* readText(join(review, "seal.json")), /"gen": 1/u);
    assert.equal(
      Schema.decodeSync(LedgerJson)(
        yield* readText(join(review, "ledger.json"))
      ).entries.length,
      fixtureLedger.entries.length
    );
  })
);

test(
  "a ledger and seal pair stopped before its commit point reads as the old pair",
  scopedTest(function* reopenOldPair() {
    const { withPlatform, state } = yield* fresh;
    const seal = yield* sealed(state);
    const next = bareSeal({ gen: 1, id: ID, postImage: "worktree" });

    const reopened = yield* withPlatform(
      Effect.gen(function* stopped() {
        yield* (yield* RecordCommit).commit(seal.id, {
          ledger: emptyLedger,
          seal,
          out: undefined,
        });

        const failing = yield* recordsWith(yield* failingRename("commit.json"));
        yield* failing
          .commit(next.id, {
            ledger: fixtureLedger,
            seal: next,
            out: undefined,
          })
          .pipe(Effect.flip);

        const st = yield* recordsWith(yield* FileSystem.FileSystem);

        return {
          entries: (yield* st.loadLedger(ID)).entries.length,
          gen: (yield* st.load(ID)).gen,
        };
      })
    );

    assert.deepEqual(reopened, { entries: 0, gen: 0 });
  })
);

/** Ages a review: its record files and then its directory, last written long ago. */
const age = Effect.fnUntraced(function* age(state: string, id: string = ID) {
  const { join } = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const old = new Date((yield* Clock.currentTimeMillis) - 40 * 86_400_000);
  const review = join(state, id);

  for (const name of yield* fs.readDirectory(review)) {
    yield* fs.utimes(join(review, name), old, old);
  }

  yield* fs.utimes(review, old, old);
});

test(
  "retention removes an aged review",
  scopedTest(function* evictAgedReview() {
    const { withPlatform, state } = yield* fresh;
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const seal = yield* sealed(state);

    yield* withPlatform(
      RecordCommit.use((st) =>
        st.commit(seal.id, { ledger: emptyLedger, seal, out: undefined })
      )
    );
    yield* age(state);
    yield* withPlatform(RecordDiscovery.use((st) => st.gc()));
    assert.equal(yield* fs.exists(join(state, ID)), false);
  })
);

test(
  "retention uses the directory's age when no record files exist",
  scopedTest(function* evictAgedDirectory() {
    const { withPlatform, state } = yield* fresh;
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;

    yield* sealed(state);
    yield* age(state);
    yield* withPlatform(RecordDiscovery.use((st) => st.gc()));
    assert.equal(yield* fs.exists(join(state, ID)), false);
  })
);

test(
  "retention observes directory age, then the writer, then write evidence before removal",
  scopedTest(function* inspectBeforeEvicting() {
    const { withPlatform, state } = yield* fresh;
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const review = join(state, ID);
    const unrelated = join(state, "not-a-seal");
    const old = new Date(0);
    const observed: string[] = [];

    yield* sealed(state);
    yield* fs.makeDirectory(unrelated);
    yield* fs.utimes(unrelated, old, old);
    yield* fs.utimes(review, old, old);

    yield* withPlatform(
      Effect.gen(function* sweepOrder() {
        yield* TestClock.setTime(32 * 86_400_000);
        const real = yield* FileSystem.FileSystem;
        const paths = yield* Path.Path;

        const denied = badArgument({
          description: "injected directory stat failure",
          method: "stat",
          module: "FileSystem",
        });

        let info: "missing mtime" | "fault" | "old" = "missing mtime";
        let claimed = true;

        const filesystem = FileSystem.FileSystem.of({
          ...real,
          remove: (path, options) =>
            real.remove(path, options).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (path === review) {
                    observed.push("remove review");
                  }
                })
              )
            ),
          stat: (path) =>
            Effect.suspend(() => {
              observed.push(
                path === review ? "directory" : paths.basename(path)
              );

              if (path !== review || info === "old") {
                return real.stat(path);
              }

              return info === "fault"
                ? Effect.fail(denied)
                : real.stat(path).pipe(
                    Effect.map((value) => ({
                      ...value,
                      mtime: Option.none(),
                    }))
                  );
            }),
        });

        const scan = yield* discoveryWith(filesystem);

        const sweep = scan.gc().pipe(
          Effect.provideService(
            ActiveSeal,
            activeSeal(() => {
              observed.push("writer");

              return claimed;
            })
          )
        );

        yield* sweep;
        assert.deepEqual(observed.splice(0), ["directory"]);
        info = "fault";
        yield* sweep;
        assert.deepEqual(observed.splice(0), ["directory"]);
        info = "old";
        yield* sweep;
        assert.deepEqual(observed.splice(0), ["directory", "writer"]);
        assert.ok(yield* real.exists(review));
        claimed = false;
        yield* sweep;
        assert.deepEqual(observed.slice(0, 2), ["directory", "writer"]);
        assert.deepEqual(observed.slice(2, -1).toSorted(), [
          "commit.json",
          "ledger.json",
          "report.md",
          "seal.json",
        ]);
        assert.equal(observed.at(-1), "remove review");
      }).pipe(Effect.provide(TestClock.layer()))
    );

    assert.equal(yield* fs.exists(review), false);
    assert.equal(yield* fs.exists(unrelated), true);
  })
);

test(
  "retention keeps write evidence with an unreported mtime or at the exact cutoff",
  scopedTest(function* retainWriteEvidence() {
    const { withPlatform, state } = yield* fresh;
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const review = join(state, ID);
    const journal = join(review, "commit.json");
    const cutoff = new Date("2026-01-01T00:00:00.000Z");
    const earlier = new Date(cutoff.getTime() - 1000);
    yield* sealed(state);
    yield* writeText(journal, "committed pair write evidence");
    yield* fs.utimes(review, earlier, earlier);
    yield* fs.utimes(journal, cutoff, cutoff);

    yield* withPlatform(
      Effect.gen(function* sweep() {
        yield* TestClock.setTime(cutoff.getTime() + 31 * 86_400_000);
        const real = yield* FileSystem.FileSystem;

        const missingMtime = FileSystem.FileSystem.of({
          ...real,
          stat: (path) =>
            real
              .stat(path)
              .pipe(
                Effect.map((info) =>
                  path === journal ? { ...info, mtime: Option.none() } : info
                )
              ),
        });

        yield* (yield* discoveryWith(real)).gc();
        assert.ok(
          yield* real.exists(review),
          "equality does not make a write old"
        );

        yield* real.utimes(journal, earlier, earlier);
        yield* (yield* discoveryWith(missingMtime)).gc();
        assert.ok(
          yield* real.exists(review),
          "unknown mtime does not mean missing file"
        );

        yield* (yield* discoveryWith(real)).gc();
        assert.equal(
          yield* real.exists(review),
          false,
          "earlier known mtime permits removal"
        );
      }).pipe(Effect.provide(TestClock.layer()))
    );
  })
);

test(
  "retention keeps an aged review that a writer made current after retention first saw it",
  scopedTest(function* retainResumedReview() {
    const { withPlatform, state } = yield* fresh;
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const seal = yield* sealed(state);
    const review = join(state, ID);

    yield* withPlatform(
      RecordCommit.use((st) =>
        st.commit(seal.id, { ledger: emptyLedger, seal, out: undefined })
      )
    );
    yield* age(state);

    const resumed = bareSeal({
      gen: 0,
      id: ID,
      ownerSession: SessionIdSchema.make("ses_takeover"),
      postImage: "worktree",
    });

    yield* withPlatform(
      Effect.gen(function* raced() {
        const writer = yield* RecordCommit;
        const real = yield* FileSystem.FileSystem;
        let paused = false;

        // Retention observes the aged directory; before it continues, another session resumes the review.
        const pausing = FileSystem.FileSystem.of({
          ...real,
          stat: (path) =>
            real.stat(path).pipe(
              Effect.tap(() =>
                path === review && !paused
                  ? Effect.sync(() => {
                      paused = true;
                    }).pipe(
                      Effect.andThen(
                        writer.commit(resumed.id, {
                          seal: resumed,
                          out: undefined,
                        })
                      ),
                      Effect.orDie
                    )
                  : Effect.void
              )
            ),
        });

        yield* (yield* discoveryWith(pausing)).gc();
        assert.ok(paused);
      })
    );

    assert.equal(yield* fs.exists(review), true);
    const kept = yield* withPlatform(Records.use((st) => st.load(ID)));
    assert.equal(kept.ownerSession, "ses_takeover");
  })
);

test(
  "retention keeps a newly committed pair even if its first canonical replacement fails",
  scopedTest(function* retainCommittedPair() {
    const { withPlatform, state } = yield* fresh;
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const seal = yield* sealed(state);
    const next = bareSeal({ gen: 1, id: ID, postImage: "worktree" });
    const review = join(state, ID);

    yield* withPlatform(
      RecordCommit.use((st) =>
        st.commit(seal.id, { ledger: emptyLedger, seal, out: undefined })
      )
    );
    yield* age(state);
    const oldSeal = yield* readText(join(review, "seal.json"));
    const oldLedger = yield* readText(join(review, "ledger.json"));

    expectWarnings(/finishing the pair commit of \S+: [\s\S]*rename/u);
    yield* withPlatform(
      Effect.gen(function* raced() {
        const real = yield* FileSystem.FileSystem;
        const writer = yield* recordsWith(yield* failingRename("ledger.json"));

        const publish = yield* Effect.cached(
          writer
            .commit(next.id, {
              ledger: fixtureLedger,
              seal: next,
              out: undefined,
            })
            .pipe(Effect.orDie)
        );

        const pausing = FileSystem.FileSystem.of({
          ...real,
          stat: (path) =>
            real.stat(path).pipe(
              // Hand the sweep the old stat only after the journal has been published.
              Effect.tap(() => (path === review ? publish : Effect.void))
            ),
        });

        yield* (yield* discoveryWith(pausing)).gc();
      })
    );

    assert.equal(yield* fs.exists(join(review, "commit.json")), true);
    assert.equal(yield* readText(join(review, "seal.json")), oldSeal);
    assert.equal(yield* readText(join(review, "ledger.json")), oldLedger);

    const kept = yield* withPlatform(
      Records.use((st) =>
        Effect.all([st.load(ID), st.loadLedger(ID)], { concurrency: 1 })
      )
    );

    assert.equal(kept[0].gen, 1);
    assert.deepEqual(kept[1], fixtureLedger);
  })
);

test(
  "retention keeps an aged review that ActiveSeal says has a live writer, and evicts an unclaimed one",
  scopedTest(function* retainClaimedReview() {
    const { withPlatform, state } = yield* fresh;
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const other = SealIdSchema.make("directorate-20260101000000-fedcba");
    const asked: string[] = [];
    const seal = yield* sealed(state);

    yield* withPlatform(
      Effect.gen(function* aged() {
        const st = yield* RecordCommit;
        const files = yield* FileSystem.FileSystem;
        const paths = yield* Path.Path;
        yield* st.commit(ID, {
          ledger: emptyLedger,
          seal,
          out: undefined,
        });
        yield* files.makeDirectory(paths.join(state, other), {
          recursive: true,
        });
        yield* st.commit(other, {
          ledger: emptyLedger,
          seal: bareSeal({ gen: 0, id: other, postImage: "worktree" }),
          out: undefined,
        });
      })
    );
    yield* age(state);
    yield* age(state, other);

    yield* withPlatform(
      RecordDiscovery.use((st) => st.gc()).pipe(
        Effect.provideService(
          ActiveSeal,
          activeSeal((id) => {
            asked.push(id);

            return id === ID;
          })
        )
      )
    );

    assert.equal(yield* fs.exists(join(state, ID)), true);
    assert.equal(yield* fs.exists(join(state, other)), false);
    assert.deepEqual(asked.toSorted(), [ID, other].toSorted());
  })
);

for (const fault of ["stat fails", "mtime is missing"]) {
  test(
    `retention keeps an aged review when its seal ${fault}`,
    scopedTest(function* retainReviewWithStatFault() {
      const { withPlatform, state } = yield* fresh;
      const { join } = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const seal = yield* sealed(state);
      const path = join(state, ID, "seal.json");

      yield* withPlatform(
        RecordCommit.use((st) =>
          st.commit(seal.id, { ledger: emptyLedger, seal, out: undefined })
        )
      );
      yield* age(state);

      if (fault === "stat fails") {
        expectWarnings(/evicting aged seal \S+[\s\S]*injected stat failure/u);
      }

      yield* withPlatform(
        Effect.gen(function* uncertain() {
          const real = yield* FileSystem.FileSystem;

          const faulted =
            fault === "stat fails"
              ? Effect.fail(
                  badArgument({
                    description: "injected stat failure",
                    method: "stat",
                    module: "FileSystem",
                  })
                )
              : real.stat(path).pipe(
                  Effect.map((info) => ({
                    ...info,
                    mtime: Option.none<Date>(),
                  }))
                );

          const unreadable = FileSystem.FileSystem.of({
            ...real,
            stat: (at) => (at === path ? faulted : real.stat(at)),
          });

          yield* (yield* discoveryWith(unreadable)).gc();
        })
      );
      assert.equal(yield* fs.exists(path), true);
    })
  );
}

test(
  "an unreadable ledger is damage naming its seal, not an empty dossier",
  scopedTest(function* reportUnreadableLedger() {
    const { withPlatform, state } = yield* fresh;
    const seal = yield* sealed(state);

    const error = yield* withPlatform(
      Effect.gen(function* unreadable() {
        const st = yield* RecordCommit;
        const files = yield* FileSystem.FileSystem;
        const paths = yield* Path.Path;
        const ledger = paths.join(state, ID, "ledger.json");
        yield* st.commit(seal.id, {
          ledger: emptyLedger,
          seal,
          out: undefined,
        });
        yield* files.remove(ledger);
        yield* files.makeDirectory(ledger);

        return yield* Records.use((records) => records.loadLedger(ID)).pipe(
          Effect.flip
        );
      })
    );

    assert.equal(error._tag, "RecordDamaged");
    assert.match(
      error.message,
      new RegExp(`Cannot read ledger for ${ID}`, "u")
    );
  })
);

test(
  "replacement writes a complete private sibling before renaming and cleans up on refusal",
  scopedTest(function* inspectReplacement() {
    const { dir, withPlatform } = yield* fresh;
    const { join } = yield* Path.Path;
    const target = join(dir, "record.json");
    yield* writeText(target, "old");

    yield* withPlatform(
      Effect.gen(function* replacing() {
        const real = yield* FileSystem.FileSystem;
        const paths = yield* Path.Path;

        const refused = badArgument({
          description: "injected replacement refusal",
          method: "rename",
          module: "FileSystem",
        });

        let refuse = true;
        let renames = 0;

        const replace = yield* replacer.pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.FileSystem.of({
              ...real,
              rename: (from, to) =>
                Effect.gen(function* inspectStagedFile() {
                  const sibling = paths.dirname(from);
                  assert.equal(paths.dirname(sibling), dir);
                  assert.match(paths.basename(sibling), /^\.replacement-/u);
                  assert.equal(to, target);
                  assert.equal(yield* real.readFileString(target), "old");
                  assert.equal(
                    yield* real.readFileString(from),
                    "complete new text"
                  );
                  assert.equal((yield* real.stat(from)).mode % 0o1000, 0o600);
                  renames += 1;

                  return yield* refuse
                    ? Effect.fail(refused)
                    : real.rename(from, to);
                }),
            })
          )
        );

        const write = replace(target, "complete new text", {
          mode: 0o600,
          prefix: ".replacement-",
        });

        assert.equal(yield* write.pipe(Effect.flip), refused);
        assert.deepEqual(yield* real.readDirectory(dir), ["record.json"]);
        assert.equal(yield* real.readFileString(target), "old");
        refuse = false;
        yield* write;
        assert.equal(renames, 2);
        assert.deepEqual(yield* real.readDirectory(dir), ["record.json"]);
        assert.equal(yield* real.readFileString(target), "complete new text");
      })
    );
  })
);

test(
  "records and settings files are replaced whole, with the settings newline, leaving no temporary files",
  scopedTest(function* replaceWholeFiles() {
    const { dir, withPlatform, state } = yield* fresh;
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const seal = yield* sealed(state);
    const at = join(dir, "directorate.json");

    yield* withPlatform(
      Effect.gen(function* saved() {
        yield* (yield* RecordCommit).commit(seal.id, {
          ledger: emptyLedger,
          seal,
          out: undefined,
        });
        yield* SettingsStore.use((s) =>
          s.write("global", dir, { mode: "deep-audit" })
        );
      })
    );

    const review = join(state, ID);
    assert.deepEqual((yield* fs.readDirectory(review)).toSorted(), [
      "ledger.json",
      "seal.json",
    ]);
    assert.equal(
      yield* readText(at),
      `${Schema.encodeSync(SettingsJson)(profileSettings({ mode: "deep-audit" }))}\n`
    );
    assert.deepEqual(
      (yield* fs.readDirectory(dir)).filter((n) =>
        n.startsWith(".directorate-")
      ),
      []
    );
  })
);

test("canonical record names are disjoint from the first and numbered capture generations", () => {
  for (const [name, isCanonical, generation] of [
    ["seal.json", true, undefined],
    ["ledger.json", true, undefined],
    ["report.md", true, undefined],
    ["commit.json", false, undefined],
    ["epilogue.owed", false, undefined],
    ["snapshot.g-1", false, undefined],
    ["diff.g2.patch.bak", false, undefined],
    ["diff.patch", false, 0],
    ["snapshot", false, 0],
    ["diff.g7.patch", false, 7],
    ["snapshot.g7", false, 7],
  ] as const) {
    assert.equal(isRecordFile(name), isCanonical, name);
    assert.equal(generationOf(name), generation, name);
  }

  for (const [gen, diff, snapshot] of [
    [0, "diff.patch", "snapshot"],
    [1, "diff.g1.patch", "snapshot.g1"],
    [37, "diff.g37.patch", "snapshot.g37"],
  ] as const) {
    assert.equal(diffName(gen), diff);
    assert.equal(snapshotName(gen), snapshot);
    assert.equal(generationOf(diff), gen);
    assert.equal(generationOf(snapshot), gen);
  }
});

test(
  "writing the current generation diff leaves the earlier capture at its original path",
  scopedTest(function* preserveEarlierCapture() {
    const { withPlatform, state } = yield* fresh;
    const { join } = yield* Path.Path;
    const review = join(state, ID);
    const original = yield* sealed(state);
    const current = bareSeal({ gen: 1, id: ID, postImage: "worktree" });

    yield* withPlatform(
      Effect.gen(function* captureDiffs() {
        const artifacts = yield* CaptureArtifacts;
        const paths = yield* Path.Path;
        yield* artifacts.writeDiff(original, "first");
        yield* artifacts.writeDiff(current, "current");
        yield* artifacts.writeSnapshot(
          original,
          "src/file",
          Buffer.from("before")
        );
        yield* artifacts.writeSnapshot(
          current,
          "src/file",
          Buffer.from("after")
        );
        assert.equal(
          artifacts.diffFile(current),
          paths.join(review, "diff.g1.patch")
        );
        assert.equal(yield* artifacts.readDiff(current), "current");
        assert.equal(yield* artifacts.readDiff(original), "first");
      })
    );

    assert.equal(yield* readText(join(review, "diff.patch")), "first");
    assert.equal(yield* readText(join(review, "diff.g1.patch")), "current");
    assert.equal(yield* readText(join(review, "snapshot/src/file")), "before");
    assert.equal(
      yield* readText(join(review, "snapshot.g1/src/file")),
      "after"
    );
  })
);

test(
  "export reads numbered generations by the names the repository writes",
  scopedTest(function* exportNumberedGenerations() {
    const { withPlatform, state } = yield* fresh;
    const { join } = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const seal = bareSeal({ gen: 1, id: ID, postImage: "worktree" });
    const review = join(state, ID);
    // Generation 1 is committed without its snapshot; generation 2 was never committed.
    yield* writeTree(review, {
      "diff.patch": "g0",
      "diff.g1.patch": "g1",
      "diff.g2.patch": "g2",
    });
    yield* fs.makeDirectory(join(review, "snapshot"));
    yield* fs.makeDirectory(join(review, "snapshot.g2"));

    const staging = yield* makeScratchDir("directorate-export-");

    const out = yield* withPlatform(
      Effect.gen(function* exported() {
        const st = yield* RecordCommit;
        const paths = yield* Path.Path;
        yield* st.commit(seal.id, {
          ledger: emptyLedger,
          seal,
          out: undefined,
        });
        assert.equal(
          (yield* CaptureArtifacts).diffFile(seal),
          paths.join(review, "diff.g1.patch")
        );

        return yield* copyReview(ID, staging).pipe(
          Effect.provideService(ActiveSeal, activeSeal())
        );
      })
    );

    assert.deepEqual(out.artifacts, [
      "seal/diff.g1.patch",
      "seal/diff.patch",
      "seal/ledger.json",
      "seal/seal.json",
      "seal/snapshot",
    ]);
    assert.deepEqual(out.missingArtifacts, ["snapshot.g1"]);
  })
);
