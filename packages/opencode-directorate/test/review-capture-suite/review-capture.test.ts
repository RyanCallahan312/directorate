import { test } from "bun:test";
// Capturing a review: settings and state roots, the command adapter, and what local, paths, and diff seals hold.
import assert from "node:assert/strict";

import {
  Struct,
  Deferred,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Path,
  Result,
  Schema,
} from "effect";
import { ChildProcess } from "effect/process";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

import { runChildCommand } from "../../src/platform/command.ts";
import { gitLayer } from "../../src/platform/git.ts";
import { UnreadableFile } from "../../src/platform/git/command.ts";
import { CaptureArtifacts } from "../../src/records/records.ts";
import { finalize } from "../../src/report/filing.ts";
import {
  checkQuote,
  NotInSeal,
  readable,
  sealedFile,
  Withheld,
} from "../../src/seal/content.ts";
import { assemble, buildRegions } from "../../src/seal/diff.ts";
import { currentFingerprint } from "../../src/seal/freshness.ts";
import { OUTPUT_MAX_BYTES } from "../../src/seal/page-budget.ts";
import { AnchorRejected } from "../../src/seal/quote.ts";
import { RawDiff } from "../../src/seal/raw-diff.ts";
import { Seal } from "../../src/seal/record.ts";
import type { Target } from "../../src/seal/target.ts";
import {
  grepSealed,
  history,
  listFiles,
  readLines,
  renderRegions,
} from "../../src/seal/views.ts";
import { createSeal, recheckSeal } from "../capture-fixtures.ts";
import {
  makeScratchDir,
  readText,
  writeText,
  writeTree,
} from "../effect-test.ts";
import { emptyLedger } from "../fixtures.ts";
import { expectFailure } from "../machine-protocol.ts";
import { recordFixture } from "../record-fixture.ts";
import {
  MATH,
  T0,
  at,
  captureLocal,
  diffFile,
  g,
  join,
  lead,
  leadOf,
  local,
  present,
  regions,
  repo,
  run,
  scopedReviewTest,
  scratchRepo,
  settingsFile,
  stageLink,
  stateRoot,
  windows,
  write,
} from "../review-support.ts";

test("the global settings file follows OpenCode configuration and the native home directory", async () => {
  const all = {
    DIRECTORATE_SETTINGS: "/x/directorate.json",
    HOME: "/x/home",
    OPENCODE_CONFIG_DIR: "/x/oc",
    XDG_CONFIG_HOME: "/x/xdg",
  };

  assert.equal(await settingsFile(all), "/x/directorate.json");
  assert.equal(
    await settingsFile({ ...all, DIRECTORATE_SETTINGS: "" }),
    join("/x/oc", "directorate.jsonc")
  );
  assert.equal(
    await settingsFile({ HOME: "/x/home", XDG_CONFIG_HOME: "/x/xdg" }),
    join("/x/xdg", "opencode", "directorate.jsonc")
  );
  assert.equal(
    await settingsFile({ HOME: "/x/home" }),
    join("/x/home", ".config", "opencode", "directorate.jsonc")
  );
  assert.equal(
    await settingsFile({ USERPROFILE: "/x/windows" }),
    join("/x/windows", ".config", "opencode", "directorate.jsonc")
  );
});

test("the state root comes from Effect Config: explicit directory, XDG state, or the native home directory", async () => {
  assert.equal(
    await stateRoot({
      DIRECTORATE_STATE_DIR: "/x/directorate",
      HOME: "/x/home",
      XDG_STATE_HOME: "/x/xdg",
    }),
    "/x/directorate"
  );
  assert.equal(
    await stateRoot({ HOME: "/x/home", XDG_STATE_HOME: "/x/xdg" }),
    join("/x/xdg", "opencode-directorate")
  );
  assert.equal(
    await stateRoot({ HOME: "/x/home" }),
    join("/x/home", ".local", "state", "opencode-directorate")
  );
  assert.equal(
    await stateRoot({ USERPROFILE: "/x/windows" }),
    join("/x/windows", ".local", "state", "opencode-directorate")
  );
});

test("the command adapter keeps argv and binary output intact, and caps each output stream", async () => {
  const argv = "a b; literal";
  const options = { maxOutputBytes: 32, timeout: Duration.seconds(5) };

  const out = await run(
    runChildCommand(
      process.execPath,
      [
        "-e",
        "process.stdout.write(Buffer.from([0, 255])); process.stdout.write(process.argv[1])",
        argv,
      ],
      options
    )
  );

  assert.deepEqual(
    out,
    Uint8Array.from([0, 255, ...new TextEncoder().encode(argv)])
  );

  const exceedsCap = async (stream: "stdout" | "stderr") => {
    const overflow = expectFailure(
      await run(
        Effect.exit(
          runChildCommand(
            process.execPath,
            ["-e", `process.${stream}.write(Buffer.alloc(33))`],
            options
          )
        )
      ),
      Schema.is(
        Schema.TaggedStruct("ChildOutputOverflow", {
          message: Schema.String,
          overflow: Schema.Literals(["stdout", "stderr"]),
        })
      )
    );

    assert.equal(overflow.overflow, stream);
    assert.match(
      overflow.message,
      new RegExp(`${stream} exceeded 32 bytes`, "u")
    );
  };

  await exceedsCap("stdout");
  await exceedsCap("stderr");
});

test(
  "interrupting the command waits for the spawned process to exit",
  { timeout: 5000 },
  async () => {
    await run(
      Effect.gen(function* simulateExit() {
        const spawner = yield* ChildProcessSpawner;

        const started =
          yield* Deferred.make<
            Effect.Success<ReturnType<typeof spawner.spawn>>
          >();

        const withHandle = {
          ...spawner,
          spawn: (...args: Parameters<typeof spawner.spawn>) =>
            spawner
              .spawn(...args)
              .pipe(Effect.tap((child) => Deferred.succeed(started, child))),
        };

        const fiber = yield* runChildCommand(
          process.execPath,
          ["-e", "setInterval(() => {}, 1000)"],
          { timeout: Duration.seconds(10) }
        ).pipe(
          Effect.provideService(ChildProcessSpawner, withHandle),
          Effect.forkChild
        );

        const handle = yield* Deferred.await(started);
        yield* Fiber.interrupt(fiber);
        assert.equal(yield* handle.isRunning, false);
      })
    );
  }
);

test("paths capture and freshness interpret bracketed directories literally", async () => {
  const dir = repo({
    "[route]/tracked.ts": "inside\n",
    "r/tracked.ts": "outside\n",
  });

  write(dir, "[route]/new.ts", "new inside\n");
  write(dir, "r/new.ts", "new outside\n");

  const seal = await run(
    createSeal({
      mode: "standard",
      repo: dir,
      target: { kind: "paths", paths: ["[route]/"] },
    })
  );

  assert.deepEqual(
    seal.files.map((f) => f.path),
    ["[route]/new.ts", "[route]/tracked.ts"]
  );
  assert.deepEqual(
    seal.regions.map((r) => r.file),
    ["[route]/new.ts", "[route]/tracked.ts"]
  );
  write(dir, "r/tracked.ts", "changed outside\n");
  const fingerprintResult = await run(currentFingerprint(seal));
  assert.equal(fingerprintResult.fingerprint, seal.fingerprint);
  write(dir, "[route]/tracked.ts", "changed inside\n");
  const fingerprintResult2 = await run(currentFingerprint(seal));
  assert.notEqual(fingerprintResult2.fingerprint, seal.fingerprint);

  const diff = await run(
    createSeal({
      mode: "standard",
      repo: dir,
      target: { kind: "local", paths: ["[route]"] },
    })
  );

  assert.deepEqual(diff.files.map((f) => f.path).toSorted(), [
    "[route]/new.ts",
    "[route]/tracked.ts",
  ]);

  const matches = await run(
    grepSealed(diff, "changed", { paths: ["[route]"] })
  );

  assert.match(matches, /^\[route\]\/tracked.ts:/mu);
  assert.doesNotMatch(matches, /^r\//mu);
  const outside = await run(readLines(diff, "r/tracked.ts", "new"));
  assert.match(
    outside,
    /base .*outside the sealed scope; working tree not captured/u
  );
  assert.doesNotMatch(outside, /changed outside/u);
});

test(
  "a partially staged file has three distinct sealed comparisons; subsequent staging cannot rewrite evidence",
  scopedReviewTest(function* stagedComparisons() {
    const path = yield* Path.Path;
    const dir = yield* scratchRepo();
    const file = "src/math.ts";
    const edit = (text: string) => writeText(path.join(dir, file), text);

    const seal = (
      kind: "staged" | "unstaged" | "local",
      includeUntracked?: boolean
    ) =>
      createSeal({
        repo: dir,
        mode: "standard",
        target: { kind, includeUntracked },
      });

    yield* edit("index\n");
    g(dir, "add", file);
    yield* edit("working tree\n");
    yield* writeText(path.join(dir, "new.ts"), "new\n");
    const staged = yield* seal("staged");
    const unstaged = yield* seal("unstaged");
    const all = yield* seal("local");
    const withNew = yield* seal("unstaged", true);
    assert.deepEqual(
      unstaged.files.map((f) => f.path),
      [file]
    );
    assert.deepEqual(
      staged.files.map((f) => f.path),
      [file]
    );
    assert.ok(withNew.files.some((f) => f.path === "new.ts"));
    assert.match(
      yield* readText(yield* diffFile(unstaged)),
      /-index\n\+working tree/u
    );
    assert.doesNotMatch(
      yield* readText(yield* diffFile(staged)),
      /working tree/u
    );
    assert.equal(yield* sealedFile(all, file, "old"), MATH);
    assert.equal(yield* sealedFile(all, file), "working tree\n");
    yield* edit("later\n");
    assert.equal(
      (yield* currentFingerprint(staged)).fingerprint,
      staged.fingerprint
    );
    yield* edit("working tree\n");
    g(dir, "add", file);
    assert.notEqual(
      (yield* currentFingerprint(unstaged)).fingerprint,
      unstaged.fingerprint
    );
    assert.notEqual(
      (yield* currentFingerprint(staged)).fingerprint,
      staged.fingerprint
    );
    assert.equal(yield* sealedFile(staged, file, "old"), MATH);
    assert.equal(yield* sealedFile(staged, file), "index\n");
    assert.equal(yield* sealedFile(unstaged, file, "old"), "index\n");
    assert.equal(yield* sealedFile(unstaged, file), "working tree\n");
    yield* edit("other\n");
    assert.match(
      yield* grepSealed(staged, "index|working tree"),
      /src\/math.ts:1:index/u
    );
    assert.doesNotMatch(
      yield* grepSealed(staged, "working tree"),
      /src\/math.ts/u
    );
    assert.match(
      yield* grepSealed(unstaged, "working tree"),
      /src\/math.ts:1:working tree/u
    );
    assert.doesNotMatch(
      yield* grepSealed(unstaged, "other|index"),
      /src\/math.ts/u
    );
  })
);

test(
  "index drift during capture retries before publishing a mixed patch and baseline",
  scopedReviewTest(function* stagingDuringCapture() {
    const dir = yield* scratchRepo();
    yield* writeTree(dir, { "src/math.ts": "second\n" });
    const fs = yield* FileSystem.FileSystem;
    const file = (yield* Path.Path).join(dir, "src/math.ts");
    let attempts = 0;

    const sealed = yield* createSeal(
      { mode: "standard", repo: dir, target: { kind: "unstaged" } },
      () =>
        Effect.gen(function* stage() {
          attempts += 1;

          if (attempts === 1) {
            g(dir, "add", "src/math.ts");
            yield* fs.writeFileString(file, "third\n").pipe(Effect.orDie);
          }
        })
    );

    assert.equal(attempts, 2);
    assert.equal(yield* sealedFile(sealed, "src/math.ts", "old"), "second\n");
    assert.equal(yield* sealedFile(sealed, "src/math.ts"), "third\n");
    assert.match(yield* readText(yield* diffFile(sealed)), /-second\n\+third/u);
  })
);

test(
  "literal restrictions and exclusions compose with branch, revision diffs and revision snapshots",
  scopedReviewTest(function* selection() {
    const dir = yield* scratchRepo();
    g(dir, "switch", "-qc", "topic");
    yield* writeTree(dir, {
      "src/math.ts": "selected\n",
      "src/skip.ts": "excluded\n",
      "outside.ts": "outside\n",
    });
    g(dir, "add", ".");
    g(dir, "commit", "-qm", "changes");
    yield* writeTree(dir, { "src/math.ts": "later\n" });
    const filters = { paths: ["src"], exclude: ["src/skip.ts"] };

    for (const kind of ["commit", "auto", "range", "compare"] as const) {
      const seal = yield* createSeal({
        repo: dir,
        mode: "standard",
        target: {
          kind,
          ...filters,
          base: kind === "range" || kind === "compare" ? "main" : undefined,
        },
      });

      assert.deepEqual(
        seal.files.map((f) => f.path),
        ["src/math.ts"]
      );
      assert.equal(
        yield* sealedFile(seal, "src/math.ts"),
        kind === "auto" ? "later\n" : "selected\n"
      );
    }

    const snapshot = yield* createSeal({
      repo: dir,
      mode: "standard",
      target: { kind: "paths", head: "main", ...filters },
    });

    assert.ok(
      snapshot.regions.some((r) => r.file === "src/math.ts" && !r.patchStart)
    );
    assert.equal(yield* sealedFile(snapshot, "src/math.ts"), MATH);
  })
);

test(
  "exact comparisons include divergent tips; filtered ranges and symbolic snapshots only stale on selected changes",
  scopedReviewTest(function* divergentTips() {
    const dir = yield* scratchRepo();

    const seal = (target: typeof Target.Encoded) =>
      createSeal({ repo: dir, mode: "standard", target });

    g(dir, "switch", "-qc", "feature");
    yield* writeTree(dir, { "src/math.ts": "feature\n" });
    g(dir, "commit", "-qam", "feature");
    g(dir, "switch", "-q", "main");
    yield* writeTree(dir, { "main-only.ts": "base tip\n" });
    g(dir, "add", ".");
    g(dir, "commit", "-qm", "main");
    const tips = { base: "main", head: "feature" };
    const compare = yield* seal({ kind: "compare", ...tips });
    const range = yield* seal({ kind: "range", ...tips });
    assert.deepEqual(
      compare.files.map((f) => f.path),
      ["main-only.ts", "src/math.ts"]
    );
    assert.deepEqual(
      range.files.map((f) => f.path),
      ["src/math.ts"]
    );
    assert.equal(
      yield* sealedFile(compare, "main-only.ts", "old"),
      "base tip\n"
    );
    const narrowed = yield* seal({ kind: "range", ...tips, paths: ["src"] });

    const snapshot = yield* seal({
      kind: "paths",
      head: "feature",
      paths: ["src"],
    });

    g(dir, "switch", "-q", "feature");
    yield* writeTree(dir, { "other.ts": "unrelated\n" });
    g(dir, "add", ".");
    g(dir, "commit", "-qm", "unrelated");

    for (const captured of [narrowed, snapshot]) {
      assert.equal(
        (yield* currentFingerprint(captured)).fingerprint,
        captured.fingerprint
      );
    }

    yield* writeTree(dir, { "src/math.ts": "fix\n" });
    g(dir, "commit", "-qam", "fix");

    for (const captured of [narrowed, snapshot]) {
      assert.notEqual(
        (yield* currentFingerprint(captured)).fingerprint,
        captured.fingerprint
      );
      assert.equal(yield* sealedFile(captured, "src/math.ts"), "feature\n");
    }
  })
);

test(
  "re-checks advance the index on the selected side and reject switching baselines",
  scopedReviewTest(function* restage() {
    const dir = yield* scratchRepo();
    const path = "src/math.ts";
    yield* writeTree(dir, { [path]: "index\n" });
    g(dir, "add", path);
    yield* writeTree(dir, { [path]: "disk\n" });

    const reported = (kind: "staged" | "unstaged") =>
      createSeal({
        repo: dir,
        mode: "standard",
        target: { kind, paths: ["src"] },
      }).pipe(
        Effect.map((seal) => Seal.make(Struct.assign(seal, { reportedAt: T0 })))
      );

    const staged = yield* reported("staged");
    const unstaged = yield* reported("unstaged");

    const switched = yield* Effect.flip(
      recheckSeal({
        prior: unstaged,
        ledger: emptyLedger,
        owner: lead,
        target: { kind: "local" },
      })
    );

    assert.match(switched.message, /different baseline source/u);
    g(dir, "add", path);
    yield* writeTree(dir, { [path]: "fix\n" });

    const ready = yield* recheckSeal({
      prior: staged,
      ledger: emptyLedger,
      owner: lead,
    });

    const pending = yield* recheckSeal({
      prior: unstaged,
      ledger: emptyLedger,
      owner: lead,
    });

    assert.equal(yield* sealedFile(ready.seal, path), "disk\n");
    assert.equal(yield* sealedFile(pending.seal, path, "old"), "disk\n");
    assert.equal(yield* sealedFile(pending.seal, path), "fix\n");
    assert.deepEqual(pending.seal.target.paths, ["src"]);
    assert.deepEqual(pending.files, ["(base moved)", path]);
    assert.deepEqual(ready.files, [path]);
  })
);

const reportForComparison = Effect.fnUntraced(function* reportForComparison(
  seal: Seal
) {
  const reported = Seal.make(Struct.assign(seal, { reportedAt: T0 }));
  yield* (yield* recordFixture).commit(reported.id, {
    seal: reported,
    out: undefined,
  });

  return reported;
});

test(
  "since a reported deletion, an absent secret and an unchanged excluded artifact do not make the next Directive partial",
  scopedReviewTest(function* absentSecret() {
    const dir = yield* scratchRepo({
      ".env": "fixture\n",
      "src/math.ts": MATH,
      "bun.lock": "one\n",
    });

    g(dir, "rm", "-q", ".env");
    yield* writeTree(dir, { "bun.lock": "two\n" });
    yield* reportForComparison(
      yield* createSeal({
        repo: dir,
        mode: "standard",
        target: { kind: "local" },
      })
    );
    yield* writeTree(dir, { "src/math.ts": "edit\n" });

    const delta = yield* createSeal({
      repo: dir,
      mode: "standard",
      target: { kind: "since" },
    });

    assert.deepEqual(
      delta.files.map((f) => f.path),
      ["src/math.ts"]
    );
    const read = regions(delta, () => ({ ownerRead: true, readBy: ["owner"] }));
    const directive = yield* finalize(read, emptyLedger, {});
    assert.doesNotMatch(
      directive.md,
      /secret-like file|withheld and not reviewed/u
    );
    assert.match(directive.md, /status: \*\*complete\*\*/u);
    yield* writeTree(dir, { ".env": "restored\n" });

    const restored = yield* createSeal({
      repo: dir,
      mode: "standard",
      target: { kind: "since" },
    });

    assert.equal(
      restored.files.find((file) => file.path === ".env")?.status,
      "added"
    );
    assert.doesNotMatch(
      yield* readText(yield* diffFile(restored)),
      /restored/u
    );
  })
);

test(
  "a staged lockfile retains identity without saving bytes; only restaging it changes staged freshness",
  scopedReviewTest(function* stagedLock() {
    const dir = yield* scratchRepo({
      "bun.lock": "version one\n",
      "src/math.ts": MATH,
    });

    yield* writeTree(dir, {
      "bun.lock": "version two\n",
      "src/math.ts": "source\n",
    });
    g(dir, "add", ".");

    const staged = yield* reportForComparison(
      yield* createSeal({
        repo: dir,
        mode: "standard",
        target: { kind: "staged" },
      })
    );

    const artifacts = yield* CaptureArtifacts;
    assert.equal(yield* artifacts.readSnapshot(staged, "bun.lock"), undefined);
    assert.doesNotMatch(
      yield* readText(yield* diffFile(staged)),
      /version two/u
    );

    const unstaged = yield* createSeal({
      repo: dir,
      mode: "standard",
      target: { kind: "unstaged", paths: ["bun.lock"] },
    });

    assert.equal(yield* artifacts.readBase(unstaged, "bun.lock"), undefined);
    assert.match(yield* grepSealed(unstaged, "version two"), /0 matches/u);
    yield* writeTree(dir, { "bun.lock": "version three\n" });
    assert.equal(
      (yield* currentFingerprint(staged)).fingerprint,
      staged.fingerprint
    );
    g(dir, "add", "bun.lock");
    assert.notEqual(
      (yield* currentFingerprint(staged)).fingerprint,
      staged.fingerprint
    );

    const since = () =>
      createSeal({ repo: dir, mode: "standard", target: { kind: "since" } });

    const changed = yield* since();
    assert.deepEqual(
      changed.files.map((f) => f.path),
      ["bun.lock"]
    );
    yield* writeTree(dir, { "bun.lock": "version two\n" });
    assert.deepEqual((yield* since()).files, []);
  })
);

for (const { path, scoped } of [
  { path: "sub/bun.lock", scoped: false },
  { path: "sub/dependencies.txt", scoped: true },
]) {
  test(
    `restaging a high-similarity rename to ${path} retains lockfile identity while withholding its bytes`,
    scopedReviewTest(function* renamedLock() {
      const shared = "dependency = 1\n".repeat(40);

      const dir = yield* scratchRepo({
        "bun.lock": `${shared}original\n`,
        "src/math.ts": MATH,
      });

      yield* writeTree(dir, { "sub/keep.ts": "placeholder\n" });
      g(dir, "mv", "bun.lock", path);

      const stage = Effect.fnUntraced(function* stage(version: string) {
        yield* writeTree(dir, { [path]: `${shared + version}\n` });
        g(dir, "add", path);

        const [status, from, to] = g(
          dir,
          "diff",
          "--cached",
          "-M",
          "--name-status"
        )
          .trim()
          .split("\t");

        assert.match(present(status), /^R\d+$/u);
        assert.deepEqual([from, to], ["bun.lock", path]);
      });

      yield* stage("first");

      const pathsFields = scoped ? { paths: [path] } : {};

      const staged = yield* reportForComparison(
        yield* createSeal({
          repo: dir,
          mode: "standard",
          target: {
            kind: "staged",
            ...pathsFields,
          },
        })
      );

      assert.equal(
        staged.files.find((f) => f.path === path)?.oldPath,
        "bun.lock"
      );
      const artifacts = yield* CaptureArtifacts;
      assert.equal(yield* artifacts.readSnapshot(staged, path), undefined);
      assert.doesNotMatch(
        yield* readText(yield* diffFile(staged)),
        /dependency = 1/u
      );
      yield* stage("second");
      assert.notEqual(
        (yield* currentFingerprint(staged)).fingerprint,
        staged.fingerprint
      );

      if (scoped) {
        return;
      }

      yield* stage("first");

      const since = yield* createSeal({
        repo: dir,
        mode: "standard",
        target: { kind: "since", since: staged.id, paths: ["sub/bun.lock"] },
      });

      assert.deepEqual(since.files, []);
    })
  );
}

for (const ending of ["", "\n"]) {
  test(
    `since-reviews compare raw symlink targets across index and working-tree snapshots ${ending ? "with a trailing newline" : "without a trailing newline"}`,
    scopedReviewTest(function* linkIdentity() {
      const dir = yield* scratchRepo({
        "plain.ts": "one\n",
        "other.ts": "two\n",
        "regular.ts": "symlink -> other.ts\n",
      });

      const fs = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;
      stageLink(dir, "link.ts", `plain.ts${ending}`);

      const staged = yield* reportForComparison(
        yield* createSeal({
          repo: dir,
          mode: "standard",
          target: { kind: "staged" },
        })
      );

      const worktree = yield* reportForComparison(
        yield* createSeal({
          repo: dir,
          mode: "standard",
          target: { kind: "local" },
        })
      );

      const since = (prior: Seal) =>
        createSeal({
          repo: dir,
          mode: "standard",
          target: { kind: "since", since: prior.id },
        });

      for (const prior of [staged, worktree]) {
        const same = yield* since(prior);
        assert.deepEqual(same.files, []);
        assert.deepEqual(same.regions, []);
      }

      yield* fs.remove(paths.join(dir, "link.ts"));
      stageLink(dir, "link.ts", `other.ts${ending}`);

      for (const prior of [staged, worktree]) {
        const changed = yield* since(prior);
        assert.deepEqual(
          changed.files.map((f) => [f.path, f.status]),
          [["link.ts", "modified"]]
        );
        const patch = yield* readText(yield* diffFile(changed));
        assert.match(patch, /^-plain\.ts$/mu);
        assert.match(patch, /^\+other\.ts$/mu);
        yield* checkQuote(changed, at("link.ts", 1), "other.ts");
        yield* checkQuote(changed, at("link.ts", 1, "old"), "plain.ts");
        yield* checkQuote(changed, at("link.ts", 1), "symlink -> other.ts");
        expectFailure(
          yield* Effect.exit(
            checkQuote(changed, at("regular.ts", 1), "other.ts")
          ),
          Schema.is(AnchorRejected)
        );
      }
    })
  );
}

test(
  "a fresh review since the last seal compares against frozen bytes, including reversions, and inherits its boundaries",
  scopedReviewTest(function* sinceReview() {
    const dir = yield* scratchRepo();

    const seal = (target: typeof Target.Encoded) =>
      createSeal({ repo: dir, mode: "standard", target });

    yield* writeTree(dir, {
      "src/math.ts": "first\n",
      "src/new.ts": "added\n",
    });
    const initial = yield* seal({ kind: "local", paths: ["src"] });
    const earlier = yield* reportForComparison(initial);
    yield* writeTree(dir, { "src/math.ts": MATH, "other.ts": "outside\n" });
    const delta = yield* seal({ kind: "since" });
    assert.equal(delta.target.since, earlier.id);
    assert.deepEqual(
      delta.files.map((f) => f.path),
      ["src/math.ts"]
    );
    assert.equal(yield* sealedFile(delta, "src/math.ts", "old"), "first\n");
    assert.equal(yield* sealedFile(delta, "src/math.ts"), MATH);
    assert.equal(yield* sealedFile(delta, "src/new.ts", "old"), "added\n");
    assert.match(yield* readText(yield* diffFile(delta)), /-first/u);
    assert.equal(
      (yield* currentFingerprint(delta)).fingerprint,
      delta.fingerprint
    );

    const invalid = yield* Effect.flip(
      seal({ kind: "since", since: earlier.id, paths: ["other.ts"] })
    );

    assert.match(invalid.message, /outside the selected target/u);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.remove(path.join((yield* recordFixture).root, earlier.id), {
      recursive: true,
    });
    yield* writeTree(dir, { "src/math.ts": "new edit\n" });

    const rechecked = yield* recheckSeal({
      prior: Seal.make(Struct.assign(delta, { reportedAt: T0 })),
      ledger: emptyLedger,
      owner: lead,
    });

    assert.equal(
      yield* sealedFile(rechecked.seal, "src/math.ts", "old"),
      "first\n"
    );
    assert.equal(
      yield* sealedFile(rechecked.seal, "src/math.ts"),
      "new edit\n"
    );
    assert.equal(rechecked.seal.target.since, earlier.id);
  })
);

test(
  "index additions, staged deletions and out-of-scope staging stay on the right side of the boundary",
  scopedReviewTest(function* indexBoundaries() {
    const dir = yield* scratchRepo();
    yield* writeTree(dir, { "src/new.ts": "new\n", "outside.ts": "outside\n" });
    g(dir, "add", "src/new.ts");
    g(dir, "rm", "-q", "src/math.ts");
    yield* writeTree(dir, {
      "src/new.ts": "edit\n",
      "src/math.ts": "replacement\n",
    });

    const seal = (kind: "staged" | "unstaged") =>
      createSeal({
        repo: dir,
        mode: "standard",
        target: { kind, paths: ["src"] },
      });

    const staged = yield* seal("staged");
    const unstaged = yield* seal("unstaged");
    assert.equal(yield* sealedFile(staged, "src/math.ts"), undefined);
    assert.equal(yield* sealedFile(unstaged, "src/math.ts"), undefined);
    assert.deepEqual(
      unstaged.files.map((f) => f.path),
      ["src/new.ts"]
    );
    assert.equal(yield* sealedFile(unstaged, "src/new.ts", "old"), "new\n");
    assert.equal(yield* sealedFile(staged, "src/new.ts"), "new\n");
    assert.match(yield* grepSealed(staged, "new"), /src\/new.ts:1:new/u);
    assert.doesNotMatch(yield* listFiles(unstaged), /src\/math.ts/u);
    g(dir, "add", "outside.ts");

    for (const captured of [staged, unstaged]) {
      assert.equal(
        (yield* currentFingerprint(captured)).fingerprint,
        captured.fingerprint
      );
    }
  })
);

test(
  "scoping to a rename destination keeps secret origins withheld across staging and commit",
  scopedReviewTest(function* withheldOrigin() {
    const dir = yield* scratchRepo();
    yield* writeTree(dir, { "private/.env": "hidden-value\n" });
    g(dir, "add", "private/.env");
    g(dir, "commit", "-qm", "fixture");
    g(dir, "mv", "private/.env", "src/moved.ts");
    yield* writeTree(dir, { "src/moved.ts": "hidden-value\nedit\n" });

    for (const kind of ["staged", "unstaged", "commit"] as const) {
      if (kind === "commit") {
        g(dir, "commit", "-qm", "move");
      }

      const captured = yield* createSeal({
        repo: dir,
        mode: "standard",
        target: { kind, paths: ["src"] },
      });

      assert.equal(
        captured.files.find((f) => f.path === "src/moved.ts")?.oldPath,
        "private/.env"
      );
      assert.doesNotMatch(
        yield* readText(yield* diffFile(captured)),
        /hidden-value/u
      );
      assert.equal(yield* sealedFile(captured, "src/moved.ts"), undefined);
      expectFailure(
        yield* Effect.exit(readable(captured, "src/moved.ts")),
        Schema.is(Withheld)
      );
      const prior = yield* reportForComparison(captured);

      const delta = yield* createSeal({
        repo: dir,
        mode: "standard",
        target: { kind: "since", since: prior.id },
      });

      assert.doesNotMatch(
        yield* readText(yield* diffFile(delta)),
        /hidden-value/u
      );
      assert.doesNotMatch(
        yield* grepSealed(delta, "hidden-value"),
        /hidden-value/u
      );

      for (const side of ["new", "old"] as const) {
        expectFailure(
          yield* Effect.exit(readable(delta, "src/moved.ts", side)),
          Schema.is(Withheld)
        );
      }
    }
  })
);

test("paths seal does not expose a base blob as the post-image of an absent sparse file", async () => {
  const dir = repo({
    "hidden/file.ts": "not checked out\n",
    "visible/file.ts": "visible\n",
  });

  g(dir, "sparse-checkout", "set", "--cone", "visible");

  const seal = await run(
    createSeal({ mode: "standard", repo: dir, target: { kind: "paths" } })
  );

  assert.equal(
    seal.files.find((f) => f.path === "hidden/file.ts")?.status,
    "deleted"
  );
  assert.ok(seal.regions.every((r) => r.file !== "hidden/file.ts"));
  assert.doesNotMatch(await run(listFiles(seal)), /hidden\/file.ts/u);

  const missing = expectFailure(
    await run(Effect.exit(readLines(seal, "hidden/file.ts", "new"))),
    Schema.is(NotInSeal)
  );

  assert.match(missing.message, /does not exist/u);
});

test("paths seal serves the captured bytes of an assume-unchanged file, and later edits make it stale", async () => {
  const dir = repo({ "src/a.ts": "committed\n", "src/b.ts": "same\n" });
  write(dir, "src/a.ts", "local edit\n");
  g(dir, "update-index", "--assume-unchanged", "src/a.ts");
  assert.equal(g(dir, "diff", "--name-only", "HEAD"), "", "git hides it");

  const seal = await run(
    createSeal({ mode: "standard", repo: dir, target: { kind: "paths" } })
  );

  assert.equal(
    seal.files.find((f) => f.path === "src/a.ts")?.status,
    "modified"
  );
  assert.equal(await run(sealedFile(seal, "src/a.ts")), "local edit\n");
  write(dir, "src/a.ts", "later edit\n");
  const later = await run(currentFingerprint(seal));
  assert.notEqual(later.fingerprint, seal.fingerprint);
  assert.equal(
    await run(sealedFile(seal, "src/a.ts")),
    "local edit\n",
    "the snapshot, not the live file"
  );
});

test(
  "a recreated staged deletion is present in the sealed diff, listing and new-side read",
  scopedReviewTest(function* recreateStagedDeletion() {
    const paths = yield* Path.Path;

    const dir = yield* scratchRepo({
      "src/a.ts": "context\noriginal\n",
      "src/same.ts": "same\n",
    });

    g(dir, "rm", "--cached", "src/a.ts");
    g(dir, "rm", "--cached", "src/same.ts");
    yield* writeText(paths.join(dir, "src/a.ts"), "context\nreplacement\n");
    const seal = yield* captureLocal(dir);
    const patch = yield* readText(yield* diffFile(seal));
    assert.match(patch, /^-original$/mu);
    assert.match(patch, /^\+replacement$/mu);
    assert.match(patch, /^ context$/mu);
    assert.doesNotMatch(patch, /src\/same.ts/u);
    assert.ok(seal.regions.every((r) => r.file !== "src/same.ts"));
    assert.deepEqual(
      seal.files.map(({ path, status }) => [path, status]),
      [["src/a.ts", "modified"]]
    );
    assert.match(yield* listFiles(seal, "src"), /^src\/a\.ts$/mu);
    assert.deepEqual(yield* readable(seal, "src/a.ts"), {
      content: "context\nreplacement\n",
      live: false,
    });
  })
);

test(
  "a diff seal covers an assume-unchanged edit git's diff hides with a region of its change",
  scopedReviewTest(function* assumeUnchangedDiff() {
    const paths = yield* Path.Path;

    const dir = yield* scratchRepo({
      "src/a.ts": "committed\n",
      "src/b.ts": "same\n",
    });

    yield* writeText(paths.join(dir, "src/a.ts"), "local edit\n");
    g(dir, "update-index", "--assume-unchanged", "src/a.ts");
    assert.equal(g(dir, "diff", "--name-only", "HEAD"), "", "git hides it");
    const seal = yield* captureLocal(dir);
    const patch = (yield* readText(yield* diffFile(seal))).split("\n");

    assert.deepEqual(
      seal.files.map(({ path, status }) => [path, status]),
      [["src/a.ts", "modified"]]
    );

    const region = present(seal.regions.find((r) => r.file === "src/a.ts"));
    const covered = patch.slice(region.patchStart - 1, region.patchEnd);
    assert.ok(covered.includes("-committed"), covered.join("\n"));
    assert.ok(covered.includes("+local edit"), covered.join("\n"));
    assert.ok(
      patch.includes("--- a/src/a.ts") && patch.includes("+++ b/src/a.ts")
    );
    const current = yield* currentFingerprint(seal);
    assert.equal(current.fingerprint, seal.fingerprint);
  })
);

test(
  "a staged deletion whose only working copy is ignored has no new side",
  scopedReviewTest(function* ignoredStagedDeletion() {
    const paths = yield* Path.Path;

    const dir = yield* scratchRepo({
      "src/a.ts": "original\n",
      "src/b.ts": "same\n",
    });

    yield* writeText(paths.join(dir, ".gitignore"), "src/a.ts\n");
    g(dir, "add", ".gitignore");
    g(dir, "commit", "-qm", "ignore");
    g(dir, "rm", "--cached", "-q", "src/a.ts");
    const seal = yield* captureLocal(dir);
    const patch = yield* readText(yield* diffFile(seal));
    assert.match(patch, /^-original$/mu);

    assert.deepEqual(
      seal.files.map(({ path, status }) => [path, status]),
      [["src/a.ts", "deleted"]]
    );
    assert.deepEqual(seal.deleted, ["src/a.ts"]);
    assert.equal(yield* sealedFile(seal, "src/a.ts"), undefined);

    const missing = expectFailure(
      yield* Effect.exit(readable(seal, "src/a.ts")),
      Schema.is(NotInSeal)
    );

    assert.match(missing.message, /does not exist/u);
    assert.doesNotMatch(yield* listFiles(seal, "src"), /src\/a\.ts/u);
    assert.match(yield* listFiles(seal, "src"), /^src\/b\.ts$/mu);
    const current = yield* currentFingerprint(seal);
    assert.equal(current.fingerprint, seal.fingerprint);
  })
);

test("history clips long patch lines even when all clipped lines fit on one page", async () => {
  const dir = repo({ "long.ts": `${"x".repeat(60_000)}\n` });
  const seal = await local(dir);

  const result = await run(
    history(seal, { kind: "show", path: "long.ts", rev: "HEAD" })
  );

  assert.ok(Buffer.byteLength(result) <= OUTPUT_MAX_BYTES);
  assert.match(result, /^\+x+ …$/mu);
});

// ---------- parsing ----------
test("diff parsing: names from raw records, hunks and offsets from the patch, mode-only changes", async () => {
  const patch = [
    "diff --git a/a.ts b/a.ts",
    "index 1..2 100644",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -1,2 +1,3 @@",
    " x",
    "+y",
    " z",
    "@@ -10,1 +11,1 @@",
    "-q",
    "+r",
    "diff --git a/run.sh b/run.sh",
    "old mode 100644",
    "new mode 100755",
    "",
  ].join("\n");

  const pieces = Schema.decodeSync(RawDiff)(
    `:100644 100644 1 2 M\0a.ts\0:100644 100755 3 3 M\0run.sh\0\0${patch}`
  );

  const { text, files } = assemble(pieces);
  assert.deepEqual(
    files.map((f) => [f.path, f.status, f.added, f.removed]),
    [
      ["a.ts", "modified", 2, 1],
      ["run.sh", "mode", 0, 0],
    ]
  );
  const builtRegions = await run(buildRegions(files, text));
  assert.deepEqual(
    builtRegions.map((r) => [r.id, r.file, r.newStart, r.newEnd]),
    [
      ["R1", "a.ts", 1, 3],
      ["R2", "a.ts", 11, 11],
      ["R3", "run.sh", 0, 0],
    ]
  );

  const incomplete = Schema.decodeResult(RawDiff)(
    `:100644 100644 1 2 M\0a.ts\0:100644 100644 1 2 M\0b.ts\0\0${patch.split("diff --git a/run.sh")[0]}`
  );

  assert.ok(Result.isFailure(incomplete), "records without their sections");
  assert.match(
    incomplete.failure.message,
    /git listed 2 patch sections but wrote 1/u,
    "records without their sections"
  );
});

test(
  "names git quotes in patch headers (quotes, tabs, non-ASCII) seal exactly; a quoted secret stays withheld",
  scopedReviewTest(function* quotedPatchPaths() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const secret = windows ? "my dir/.env" : 'my"dir/.env';
    const renamed = windows ? "ren amed.ts" : 'ren"amed.ts';
    const tabbed = windows ? "tab here.ts" : "tab\there.ts";

    const dir = yield* scratchRepo({
      [secret]: "TOKEN=one\n",
      "café.ts": "b\n",
      "has space.ts": "a\n",
      "plain.ts": "p\n",
      "t.ts": "t\n",
    });

    yield* writeTree(dir, {
      "has space.ts": "a\nconst x = 1\n",
      "café.ts": "b\nconst y = 2\n",
      [tabbed]: "const tab = 1\n",
    });
    g(dir, "mv", "plain.ts", renamed);
    yield* fs.remove(path.join(dir, "t.ts"));
    stageLink(dir, "t.ts", "plain.ts");
    yield* writeText(path.join(dir, secret), "TOKEN=supersecret\n");
    const seal = yield* captureLocal(dir);
    const byPath = new Map(seal.files.map((f) => [f.path, f]));
    assert.deepEqual(
      [...byPath.keys()].toSorted(),
      ["café.ts", "has space.ts", secret, renamed, "t.ts", tabbed].toSorted()
    );
    assert.deepEqual(
      [
        present(byPath.get(renamed)).status,
        present(byPath.get(renamed)).oldPath,
      ],
      ["renamed", "plain.ts"]
    );
    assert.equal(
      present(byPath.get("t.ts")).status,
      "modified",
      "a typechange is one file with both of git's sections"
    );
    assert.match(present(byPath.get(secret)).excluded ?? "", /secret/u);
    assert.ok(
      !(yield* readText(yield* diffFile(seal))).includes("supersecret")
    );
    assert.notEqual(
      yield* checkQuote(seal, at("has space.ts", 2), "const x = 1"),
      undefined
    );
    assert.notEqual(
      yield* checkQuote(seal, at("café.ts", 2), "const y = 2"),
      undefined
    );
    assert.notEqual(
      yield* checkQuote(seal, at(tabbed, 1), "const tab = 1"),
      undefined
    );
    const tc = seal.regions.filter((r) => r.file === "t.ts");
    assert.ok(tc.length >= 2, "both sections of the typechange are regions");
    const shown = yield* renderRegions(seal, tc, leadOf(seal));
    assert.match(shown.text, /-t$/mu);
    assert.match(shown.text, /\+symlink -> plain\.ts|\+plain\.ts/mu);
  })
);

// ---------- sealing ----------
test(
  "local seal: staged+unstaged+untracked, secrets withheld, symlinks as link text, snapshot survives later edits",
  scopedReviewTest(function* localSnapshot() {
    const path = yield* Path.Path;
    const outside = yield* makeScratchDir("directorate-out-");
    const target = path.join(outside, "outside.txt");
    yield* writeText(target, "OUTSIDE-CONTENT\n");
    const dir = yield* scratchRepo();
    yield* writeTree(dir, {
      "src/math.ts": `${MATH}export const half = (n: number) => div(n, 2)\n`,
      "src/new.ts": "export const x = 1\n",
      ".env": "TOKEN=supersecret\n",
    });
    stageLink(dir, "src/link.ts", target);
    const seal = yield* captureLocal(dir);
    assert.deepEqual(seal.files.map((f) => f.path).toSorted(), [
      ".env",
      "src/link.ts",
      "src/math.ts",
      "src/new.ts",
    ]);
    const diff = yield* readText(yield* diffFile(seal));
    assert.ok(!diff.includes("supersecret"));
    assert.match(
      (yield* sealedFile(seal, "src/link.ts")) ?? "",
      /symlink -> .*outside\.txt/u
    );
    assert.ok(!diff.includes("OUTSIDE-CONTENT"));
    yield* writeText(path.join(dir, "src/math.ts"), "changed\n");
    assert.match((yield* sealedFile(seal, "src/math.ts")) ?? "", /half/u);

    const withheld = expectFailure(
      yield* Effect.exit(readLines(seal, ".env", "new")),
      Schema.is(Withheld)
    );

    assert.match(withheld.message, /withheld/u);
  })
);

test(
  "seal race: an edit during capture forces a retry, so the diff and snapshot agree",
  scopedReviewTest(function* captureDuringEdit() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* scratchRepo();
    const file = path.join(dir, "src/math.ts");
    yield* writeText(file, `${MATH}// edit one\n`);
    let edits = 0;

    const capture = (edit: () => string | undefined) =>
      createSeal(
        { mode: "standard", owner: lead, repo: dir, target: { kind: "local" } },
        () =>
          Effect.suspend(() => {
            const content = edit();

            return content === undefined
              ? Effect.void
              : fs.writeFileString(file, content).pipe(Effect.orDie);
          })
      );

    const seal = yield* capture(() => {
      edits += 1;

      return edits === 1 ? `${MATH}// edit two\n` : undefined;
    });

    assert.match(yield* readText(yield* diffFile(seal)), /\+\/\/ edit two/u);
    assert.match((yield* sealedFile(seal, "src/math.ts")) ?? "", /edit two/u);

    const failed = expectFailure(
      yield* Effect.exit(capture(() => `${MATH}// ${(edits += 1)}\n`)),
      Schema.is(
        Schema.TaggedStruct("CaptureFailed", {
          message: Schema.String,
        })
      )
    );

    assert.match(failed.message, /kept changing/u);
  })
);

// ---------- path policy ----------
test(
  "deleted and renamed-away paths have no new side; paths mode records deletions",
  scopedReviewTest(function* deletedAndRenamedPaths() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const dir = yield* scratchRepo({
      "src/keep.ts": "k\n",
      "src/math.ts": MATH,
      "src/old.ts": "export const o = 1\n",
    });

    yield* fs.remove(path.join(dir, "src/math.ts"));
    g(dir, "mv", "src/old.ts", "src/renamed.ts");
    const seal = yield* captureLocal(dir);
    assert.ok(
      seal.deleted.includes("src/math.ts") &&
        seal.deleted.includes("src/old.ts"),
      JSON.stringify(seal.deleted)
    );
    assert.equal(yield* sealedFile(seal, "src/old.ts"), undefined);

    const rejected = expectFailure(
      yield* Effect.exit(
        checkQuote(seal, at("src/math.ts", 2), "return a / b")
      ),
      Schema.is(AnchorRejected)
    );

    assert.match(rejected.message, /does not exist/u);
    assert.notEqual(
      yield* checkQuote(seal, at("src/math.ts", 2, "old"), "return a / b"),
      undefined
    );

    const p = yield* createSeal({
      mode: "deep-audit",
      owner: lead,
      repo: dir,
      target: { kind: "paths", paths: ["src"] },
    });

    assert.ok(p.deleted.includes("src/math.ts"));
    assert.equal(yield* sealedFile(p, "src/math.ts"), undefined);
  })
);

test("reading a sealed blob fails when git fails, instead of reading as a missing file", async () => {
  const dir = repo();

  const seal = await run(
    createSeal({
      mode: "standard",
      owner: lead,
      repo: dir,
      target: { commit: "HEAD", kind: "commit" },
    })
  );

  // git exits 1 for cat-file here, which is not git's "no such path" (128). Fresh: the suite's Git is already built.
  const failingGit = Layer.fresh(gitLayer).pipe(
    Layer.provide(
      Layer.effect(
        ChildProcessSpawner,
        Effect.service(ChildProcessSpawner).pipe(
          Effect.map((spawner) => ({
            ...spawner,
            spawn: (cmd: ChildProcess.Command) =>
              spawner.spawn(
                ChildProcess.isStandardCommand(cmd) &&
                  cmd.args.includes("cat-file")
                  ? ChildProcess.make("false", [])
                  : cmd
              ),
          }))
        )
      )
    )
  );

  const unreadable = expectFailure(
    await run(
      sealedFile(seal, "src/math.ts").pipe(
        Effect.provide(failingGit),
        Effect.exit
      )
    ),
    Schema.is(UnreadableFile)
  );

  assert.match(unreadable.message, /Cannot read src\/math\.ts/u);
  assert.equal(
    await run(sealedFile(seal, "nope.ts")),
    undefined,
    "a path not in the revision is still absent"
  );
});

test("grep withholds secrets by their full name, even one containing a colon", async () => {
  const dir = repo();
  const prefix = windows ? "conf.prod" : "conf:prod";
  const source = windows ? "a.b.ts" : "a:b.ts";
  write(dir, `${prefix}/.env`, "TOKEN=supersecret\n");
  write(dir, source, "const TOKEN = 1\n");
  const seal = await local(dir);
  const out = await run(grepSealed(seal, "TOKEN"));
  assert.ok(!out.includes("supersecret"), out);
  assert.ok(out.split("\n").includes(`${source}:1:const TOKEN = 1`));
});
