import { test } from "bun:test";
// Capturing a review: settings and state roots, the command adapter, and what local, paths, and diff seals hold.
import assert from "node:assert/strict";

import {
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
import { InvalidTarget } from "../../src/seal/resolved-ends.ts";
import {
  grepSealed,
  history,
  listFiles,
  readLines,
  renderRegions,
} from "../../src/seal/views.ts";
import { createSeal } from "../capture-fixtures.ts";
import {
  makeScratchDir,
  readText,
  writeText,
  writeTree,
} from "../effect-test.ts";
import { expectFailure } from "../machine-protocol.ts";
import {
  MATH,
  at,
  captureLocal,
  diffFile,
  g,
  join,
  lead,
  leadOf,
  local,
  present,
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

test("unsupported targets reject path restrictions rather than widen the review", async () => {
  const dir = repo({ "a/file.ts": "a\n", "b/file.ts": "b\n" });

  await Promise.all(
    (["commit", "auto", "range", "pr"] as const).map(async (kind) => {
      const invalid = expectFailure(
        await run(
          Effect.exit(
            createSeal({
              mode: "standard",
              repo: dir,
              target: { kind, paths: ["a"] },
            })
          )
        ),
        Schema.is(InvalidTarget)
      );

      assert.match(invalid.message, /does not support paths/u);
    })
  );
});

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
    assert.ok(yield* checkQuote(seal, at("has space.ts", 2), "const x = 1"));
    assert.ok(yield* checkQuote(seal, at("café.ts", 2), "const y = 2"));
    assert.ok(yield* checkQuote(seal, at(tabbed, 1), "const tab = 1"));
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
    assert.ok(
      yield* checkQuote(seal, at("src/math.ts", 2, "old"), "return a / b")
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
