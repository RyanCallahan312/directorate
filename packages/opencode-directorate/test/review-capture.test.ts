// Capturing a review: settings and state roots, the command adapter, and what local, paths, and diff seals hold.
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { test } from "node:test";

import {
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Schema,
} from "effect";
import { ChildProcess } from "effect/process";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

import { runChildCommand } from "../src/platform/command.ts";
import { gitLayer } from "../src/platform/git.ts";
import { checkQuote, readable, sealedFile } from "../src/seal/content.ts";
import { assemble, buildRegions } from "../src/seal/diff.ts";
import { currentFingerprint } from "../src/seal/ends.ts";
import { OUTPUT_MAX_BYTES } from "../src/seal/page-budget.ts";
import { RawDiff } from "../src/seal/raw-diff.ts";
import {
  grepSealed,
  history,
  listFiles,
  readLines,
  renderRegions,
} from "../src/seal/views.ts";
import { createSeal } from "./fixtures.ts";
import {
  MATH,
  at,
  decodePath,
  decodeScope,
  diffFile,
  dirs,
  g,
  join,
  lead,
  leadOf,
  local,
  mkdtempSync,
  present,
  readFileSync,
  repo,
  run,
  settingsFile,
  stageLink,
  stateRoot,
  unlinkSync,
  windows,
  write,
  writeFileSync,
} from "./review-support.ts";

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
    join("/x/oc", "directorate.json")
  );
  assert.equal(
    await settingsFile({ HOME: "/x/home", XDG_CONFIG_HOME: "/x/xdg" }),
    join("/x/xdg", "opencode", "directorate.json")
  );
  assert.equal(
    await settingsFile({ HOME: "/x/home" }),
    join("/x/home", ".config", "opencode", "directorate.json")
  );
  assert.equal(
    await settingsFile({ USERPROFILE: "/x/windows" }),
    join("/x/windows", ".config", "opencode", "directorate.json")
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

  const exceedsCap = (stream: "stdout" | "stderr") =>
    assert.rejects(
      run(
        runChildCommand(
          process.execPath,
          ["-e", `process.${stream}.write(Buffer.alloc(33))`],
          options
        )
      ),
      new RegExp(`${stream} exceeded 32 bytes`, "u")
    );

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
        const started = yield* Deferred.make<number>();

        const withPid = {
          ...spawner,
          spawn: (...args: Parameters<typeof spawner.spawn>) =>
            spawner
              .spawn(...args)
              .pipe(
                Effect.tap((child) => Deferred.succeed(started, child.pid))
              ),
        };

        const fiber = yield* runChildCommand(
          process.execPath,
          ["-e", "setInterval(() => {}, 1000)"],
          { timeout: Duration.seconds(10) }
        ).pipe(
          Effect.provideService(ChildProcessSpawner, withPid),
          Effect.forkChild
        );

        const pid = yield* Deferred.await(started);
        yield* Fiber.interrupt(fiber);
        assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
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
      mode: "default",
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
      mode: "default",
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
    (["commit", "auto", "range", "pr"] as const).map((kind) =>
      assert.rejects(
        run(
          createSeal({
            mode: "default",
            repo: dir,
            target: { kind, paths: ["a"] },
          })
        ),
        /does not support paths/u
      )
    )
  );
});

test("paths seal does not expose a base blob as the post-image of an absent sparse file", async () => {
  const dir = repo({
    "hidden/file.ts": "not checked out\n",
    "visible/file.ts": "visible\n",
  });

  g(dir, "sparse-checkout", "set", "--cone", "visible");

  const seal = await run(
    createSeal({ mode: "default", repo: dir, target: { kind: "paths" } })
  );

  assert.equal(
    seal.files.find((f) => f.path === "hidden/file.ts")?.status,
    "deleted"
  );
  assert.ok(seal.regions.every((r) => r.file !== "hidden/file.ts"));
  assert.doesNotMatch(await run(listFiles(seal)), /hidden\/file.ts/u);
  await assert.rejects(
    run(readLines(seal, "hidden/file.ts", "new")),
    /does not exist/u
  );
});

test("paths seal serves the captured bytes of an assume-unchanged file, and later edits make it stale", async () => {
  const dir = repo({ "src/a.ts": "committed\n", "src/b.ts": "same\n" });
  write(dir, "src/a.ts", "local edit\n");
  g(dir, "update-index", "--assume-unchanged", "src/a.ts");
  assert.equal(g(dir, "diff", "--name-only", "HEAD"), "", "git hides it");

  const seal = await run(
    createSeal({ mode: "default", repo: dir, target: { kind: "paths" } })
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

test("a recreated staged deletion is present in the sealed diff, listing and new-side read", async () => {
  const dir = repo({
    "src/a.ts": "context\noriginal\n",
    "src/same.ts": "same\n",
  });

  g(dir, "rm", "--cached", "src/a.ts");
  g(dir, "rm", "--cached", "src/same.ts");
  write(dir, "src/a.ts", "context\nreplacement\n");
  const seal = await local(dir);
  const patch = readFileSync(await run(diffFile(seal)), "utf-8");
  assert.match(patch, /^-original$/mu);
  assert.match(patch, /^\+replacement$/mu);
  assert.match(patch, /^ context$/mu);
  assert.doesNotMatch(patch, /src\/same.ts/u);
  assert.ok(seal.regions.every((r) => r.file !== "src/same.ts"));
  assert.deepEqual(
    seal.files.map(({ path, status }) => [path, status]),
    [["src/a.ts", "modified"]]
  );
  assert.match(await run(listFiles(seal, "src")), /^src\/a\.ts$/mu);
  assert.deepEqual(await run(readable(seal, "src/a.ts")), {
    content: "context\nreplacement\n",
    live: false,
  });
});

test("a diff seal covers an assume-unchanged edit git's diff hides with a region of its change", async () => {
  const dir = repo({ "src/a.ts": "committed\n", "src/b.ts": "same\n" });
  write(dir, "src/a.ts", "local edit\n");
  g(dir, "update-index", "--assume-unchanged", "src/a.ts");
  assert.equal(g(dir, "diff", "--name-only", "HEAD"), "", "git hides it");
  const seal = await local(dir);
  const patch = readFileSync(await run(diffFile(seal)), "utf-8").split("\n");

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
  const current = await run(currentFingerprint(seal));
  assert.equal(current.fingerprint, seal.fingerprint);
});

test("a staged deletion whose only working copy is ignored has no new side", async () => {
  const dir = repo({ "src/a.ts": "original\n", "src/b.ts": "same\n" });
  write(dir, ".gitignore", "src/a.ts\n");
  g(dir, "add", ".gitignore");
  g(dir, "commit", "-qm", "ignore");
  g(dir, "rm", "--cached", "-q", "src/a.ts");
  const seal = await local(dir);
  const patch = readFileSync(await run(diffFile(seal)), "utf-8");
  assert.match(patch, /^-original$/mu);

  assert.deepEqual(
    seal.files.map(({ path, status }) => [path, status]),
    [["src/a.ts", "deleted"]]
  );
  assert.deepEqual(seal.deleted, ["src/a.ts"]);
  assert.equal(await run(sealedFile(seal, "src/a.ts")), undefined);
  await assert.rejects(run(readable(seal, "src/a.ts")), /does not exist/u);
  assert.doesNotMatch(await run(listFiles(seal, "src")), /src\/a\.ts/u);
  assert.match(await run(listFiles(seal, "src")), /^src\/b\.ts$/mu);
  const current = await run(currentFingerprint(seal));
  assert.equal(current.fingerprint, seal.fingerprint);
});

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
  assert.throws(
    () =>
      Schema.decodeSync(RawDiff)(
        `:100644 100644 1 2 M\0a.ts\0:100644 100644 1 2 M\0b.ts\0\0${patch.split("diff --git a/run.sh")[0]}`
      ),
    /git listed 2 patch sections but wrote 1/u,
    "records without their sections"
  );
});

test("names git quotes in patch headers (quotes, tabs, non-ASCII) seal exactly; a quoted secret stays withheld", async () => {
  const secret = windows ? "my dir/.env" : 'my"dir/.env';
  const renamed = windows ? "ren amed.ts" : 'ren"amed.ts';
  const tabbed = windows ? "tab here.ts" : "tab\there.ts";

  const dir = repo({
    [secret]: "TOKEN=one\n",
    "café.ts": "b\n",
    "has space.ts": "a\n",
    "plain.ts": "p\n",
    "t.ts": "t\n",
  });

  write(dir, "has space.ts", "a\nconst x = 1\n");
  write(dir, "café.ts", "b\nconst y = 2\n");
  write(dir, tabbed, "const tab = 1\n");
  g(dir, "mv", "plain.ts", renamed);
  unlinkSync(join(dir, "t.ts"));
  stageLink(dir, "t.ts", "plain.ts");
  write(dir, secret, "TOKEN=supersecret\n");
  const seal = await local(dir);
  const byPath = new Map(seal.files.map((f) => [f.path, f]));
  assert.deepEqual(
    [...byPath.keys()].toSorted(),
    ["café.ts", "has space.ts", secret, renamed, "t.ts", tabbed].toSorted()
  );
  assert.deepEqual(
    [present(byPath.get(renamed)).status, present(byPath.get(renamed)).oldPath],
    ["renamed", "plain.ts"]
  );
  assert.equal(
    present(byPath.get("t.ts")).status,
    "modified",
    "a typechange is one file with both of git's sections"
  );
  assert.match(present(byPath.get(secret)).excluded ?? "", /secret/u);
  assert.ok(
    !readFileSync(await run(diffFile(seal)), "utf-8").includes("supersecret")
  );
  assert.ok(await run(checkQuote(seal, at("has space.ts", 2), "const x = 1")));
  assert.ok(await run(checkQuote(seal, at("café.ts", 2), "const y = 2")));
  assert.ok(await run(checkQuote(seal, at(tabbed, 1), "const tab = 1")));
  const tc = seal.regions.filter((r) => r.file === "t.ts");
  assert.ok(tc.length >= 2, "both sections of the typechange are regions");
  const shown = await run(renderRegions(seal, tc, leadOf(seal)));
  assert.match(shown.text, /-t$/mu);
  assert.match(shown.text, /\+symlink -> plain\.ts|\+plain\.ts/mu);
});

test("tool paths decode to the repository's form: contained, normalized, the root only as a scope", () => {
  for (const bad of ["../etc/passwd", "/etc/passwd", "", ".", "a/.."]) {
    assert.ok(Option.isNone(decodePath(bad)), bad);
  }

  assert.deepEqual(
    [
      Option.getOrThrow(decodePath(" ./a//./b c.ts ")),
      Option.getOrThrow(decodePath("a/../b")),
    ],
    ["a/b c.ts", "b"]
  );
  assert.deepEqual(
    [".", "", "./src/"].map((v) => Option.getOrThrow(decodeScope(v))),
    ["", "", "src"]
  );
  assert.ok(Option.isNone(decodeScope("../x")));
});

// ---------- sealing ----------
test("local seal: staged+unstaged+untracked, secrets withheld, symlinks as link text, snapshot survives later edits", async () => {
  const outside = mkdtempSync(join(tmpdir(), "directorate-out-"));
  dirs.push(outside);
  const target = join(outside, "outside.txt");
  writeFileSync(target, "OUTSIDE-CONTENT\n");
  const dir = repo();
  write(
    dir,
    "src/math.ts",
    `${MATH}export const half = (n: number) => div(n, 2)\n`
  );
  write(dir, "src/new.ts", "export const x = 1\n");
  write(dir, ".env", "TOKEN=supersecret\n");
  stageLink(dir, "src/link.ts", target);
  const seal = await local(dir);
  assert.deepEqual(seal.files.map((f) => f.path).toSorted(), [
    ".env",
    "src/link.ts",
    "src/math.ts",
    "src/new.ts",
  ]);
  const diff = readFileSync(await run(diffFile(seal)), "utf-8");
  assert.ok(!diff.includes("supersecret"));
  assert.match(
    (await run(sealedFile(seal, "src/link.ts"))) ?? "",
    /symlink -> .*outside\.txt/u
  );
  assert.ok(!diff.includes("OUTSIDE-CONTENT"));
  write(dir, "src/math.ts", "changed\n");
  assert.match((await run(sealedFile(seal, "src/math.ts"))) ?? "", /half/u);
  await assert.rejects(run(readLines(seal, ".env", "new")), /withheld/u);
});

test("seal race: an edit during capture forces a retry, so the diff and snapshot agree", async () => {
  const dir = repo();
  write(dir, "src/math.ts", `${MATH}// edit one\n`);
  let edits = 0;

  const seal = await run(
    createSeal(
      { mode: "default", owner: lead, repo: dir, target: { kind: "local" } },
      () =>
        Effect.sync(() => {
          edits += 1;

          if (edits === 1) {
            write(dir, "src/math.ts", `${MATH}// edit two\n`);
          }
        })
    )
  );

  assert.match(
    readFileSync(await run(diffFile(seal)), "utf-8"),
    /\+\/\/ edit two/u
  );
  assert.match((await run(sealedFile(seal, "src/math.ts"))) ?? "", /edit two/u);
  await assert.rejects(
    run(
      createSeal(
        { mode: "default", owner: lead, repo: dir, target: { kind: "local" } },
        () =>
          Effect.sync(() =>
            write(dir, "src/math.ts", `${MATH}// ${(edits += 1)}\n`)
          )
      )
    ),
    /kept changing/u
  );
});

// ---------- path policy ----------
test("deleted and renamed-away paths have no new side; paths mode records deletions", async () => {
  const dir = repo({
    "src/keep.ts": "k\n",
    "src/math.ts": MATH,
    "src/old.ts": "export const o = 1\n",
  });

  unlinkSync(join(dir, "src/math.ts"));
  g(dir, "mv", "src/old.ts", "src/renamed.ts");
  const seal = await local(dir);
  assert.ok(
    seal.deleted.includes("src/math.ts") && seal.deleted.includes("src/old.ts"),
    JSON.stringify(seal.deleted)
  );
  assert.equal(await run(sealedFile(seal, "src/old.ts")), undefined);
  await assert.rejects(
    run(checkQuote(seal, at("src/math.ts", 2), "return a / b")),
    /does not exist/u
  );
  assert.ok(
    await run(checkQuote(seal, at("src/math.ts", 2, "old"), "return a / b"))
  );

  const p = await run(
    createSeal({
      mode: "full",
      owner: lead,
      repo: dir,
      target: { kind: "paths", paths: ["src"] },
    })
  );

  assert.ok(p.deleted.includes("src/math.ts"));
  assert.equal(await run(sealedFile(p, "src/math.ts")), undefined);
});

test("reading a sealed blob fails when git fails, instead of reading as a missing file", async () => {
  const dir = repo();

  const seal = await run(
    createSeal({
      mode: "default",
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

  const read = (path: string) =>
    run(sealedFile(seal, path).pipe(Effect.provide(failingGit)));

  await assert.rejects(read("src/math.ts"), /Cannot read src\/math\.ts/u);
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
