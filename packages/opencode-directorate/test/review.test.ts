import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { after, afterEach, test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import type { Plugin } from "@opencode/plugin/effect";
import {
  ConfigProvider,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Result,
  Schema,
} from "effect";
import { ChildProcess } from "effect/process";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { TestClock } from "effect/testing";

import { isSecret } from "../src/exclusions.ts";
import { Actor, agentOf, budgetLine } from "../src/feature/agents/agent.ts";
import {
  Dispatch,
  failedDispatches,
  followUpPrompt,
  mayBeFollowUp,
} from "../src/feature/dispatch/lifecycle.ts";
import type { TerminalStatus } from "../src/feature/dispatch/lifecycle.ts";
import {
  currentSeverity,
  decide,
  reopen,
  unresolved,
  verdictError,
} from "../src/feature/ledger/decide.ts";
import {
  Carried,
  Entry,
  EntryIdSchema,
  Ledger,
  Note,
  Verdict,
} from "../src/feature/ledger/entry.ts";
import { assess } from "../src/feature/report/directive.ts";
import { finalize } from "../src/feature/report/filing.ts";
import { renderReport } from "../src/feature/report/render.ts";
import { SettingsStore } from "../src/feature/settings/settings.ts";
import { platformLayer } from "../src/index.ts";
import type { Platform } from "../src/index.ts";
import { command } from "../src/platform/command.ts";
import { Git } from "../src/platform/git.ts";
import { CallIdSchema, SessionIdSchema } from "../src/platform/host-id.ts";
import type { SessionId } from "../src/platform/host-id.ts";
import { Host } from "../src/platform/host.ts";
import { StateRoot, Records } from "../src/records/records.ts";
import {
  checkEvidence,
  checkQuote,
  depsOf,
  readable,
  sealedFile,
} from "../src/seal/content.ts";
import {
  coverageSummary,
  dispose,
  markShown,
  Shown,
  nextRegions,
} from "../src/seal/coverage.ts";
import { assemble, buildRegions, RawDiff } from "../src/seal/diff.ts";
import { currentFingerprint } from "../src/seal/ends.ts";
import { Seal } from "../src/seal/record.ts";
import { Anchor, readerOf, Region } from "../src/seal/region.ts";
import { RepoPath, RepoScope } from "../src/seal/repo-path.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { changesSinceSeal } from "../src/seal/seal.ts";
import { Sessions } from "../src/seal/sessions.ts";
import {
  grepSealed,
  history,
  listFiles,
  OUTPUT_MAX_BYTES,
  OUTPUT_MAX_LINES,
  readLines,
  renderRegions,
} from "../src/seal/views.ts";
import {
  createSeal,
  recheckSeal,
  refreshSeal,
} from "../src/workflow/review/lifecycle.ts";
import type { Mode } from "../src/workflow/review/request.ts";
import { budget, Window } from "../src/workflow/review/window.ts";
import { bareSeal, commandFixture, emptyLedger } from "./fixtures.ts";
import { runPromise, verifyLogs } from "./logs.ts";

afterEach(verifyLogs);

const present = <T>(value: T | null | undefined): T => {
  assert.ok(value !== undefined && value !== null, "expected a value");

  return value;
};

const {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} = fs;

const { join } = nodePath;
const windows = process.platform === "win32";
const state = mkdtempSync(join(tmpdir(), "directorate-state-"));

const platformWithEnv = (env: Record<string, string>) =>
  platformLayer.pipe(
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env)))
  );

/** The platform, with seals stored under this suite's temporary state directory. */
const testPlatform = platformWithEnv({ DIRECTORATE_STATE_DIR: state });

const run = <A, E>(effect: Effect.Effect<A, E, Platform>) =>
  runPromise(effect.pipe(Effect.provide(testPlatform)));

const withGh = (script: string) => {
  const layer = testPlatform.pipe(Layer.provide(commandFixture("gh", script)));

  return <A, E>(effect: Effect.Effect<A, E, Platform>) =>
    runPromise(effect.pipe(Effect.provide(layer)));
};

// The seal store, as the tests reach it.
const store = Effect.service(Records);
const diffFile = (s: Seal) => store.pipe(Effect.map((st) => st.diffFile(s)));

/** The session of `lead`, the Liaison these tests seal as. */
const LEAD_SESSION = SessionIdSchema.make("ses_lead");

/** The seal's lead as a reader (a seal sealed outside a session is led by `lead`). */
const leadOf = (s: Seal) =>
  readerOf(s.ownerSession ?? LEAD_SESSION, s.ownerSession ?? LEAD_SESSION);

const loadSeal = (id: string) =>
  store.pipe(Effect.flatMap((st) => st.load(SealIdSchema.make(id))));

const loadLedger = (id: string) =>
  store.pipe(Effect.flatMap((st) => st.loadLedger(SealIdSchema.make(id))));

/** The seal with each region changed by `f`. */
const regions = (
  s: Seal,
  f: (r: Seal["regions"][number], i: number) => Partial<Seal["regions"][number]>
): Seal =>
  Seal.make({
    ...s,
    regions: s.regions.map((r, i) => Region.make({ ...r, ...f(r, i) })),
  });

const settingsFile = (env: Record<string, string>) =>
  runPromise(
    SettingsStore.use((s) => s.file("global", "/x/repo")).pipe(
      Effect.provide(platformWithEnv(env))
    )
  );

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

const stateRoot = (env: Record<string, string>) =>
  runPromise(
    Effect.service(StateRoot).pipe(Effect.provide(platformWithEnv(env)))
  );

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
  const options = { maxOutputBytes: 32, timeout: 5000 };

  const out = await run(
    command(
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
        command(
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

        const fiber = yield* command(
          process.execPath,
          ["-e", "setInterval(() => {}, 1000)"],
          { timeout: 10_000 }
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

const dirs: string[] = [state];

after(() => {
  for (const d of dirs) {
    rmSync(d, { force: true, recursive: true });
  }
});

const g = (dir: string, ...a: string[]) =>
  execFileSync("git", ["-C", dir, ...a], { stdio: "pipe" }).toString();

const MATH = "export function div(a: number, b: number) {\n  return a / b\n}\n";

const defaultFiles = {
  "package-lock.json": "{}\n",
  "src/math.ts": MATH,
};

const write = (dir: string, p: string, c: string | Buffer) => {
  mkdirSync(join(dir, p, ".."), { recursive: true });
  writeFileSync(join(dir, p), c);
};

const repo = (
  files: Record<string, string | Buffer> = defaultFiles
): string => {
  const dir = mkdtempSync(join(tmpdir(), "directorate-repo-"));
  dirs.push(dir);
  g(dir, "init", "-q", "-b", "main");
  g(dir, "config", "core.autocrlf", "false");
  g(dir, "config", "user.email", "t@e.com");
  g(dir, "config", "user.name", "t");

  for (const [p, c] of Object.entries(files)) {
    write(dir, p, c);
  }

  g(dir, "add", ".");
  g(dir, "commit", "-qm", "init");

  return dir;
};

const directoryLink = (target: string, link: string) =>
  symlinkSync(target, link, windows ? "junction" : "dir");

const stageLink = (dir: string, file: string, target: string) => {
  if (windows) {
    write(dir, file, target);
    const oid = g(dir, "hash-object", "-w", "--", file).trim();
    g(dir, "update-index", "--add", "--cacheinfo", `120000,${oid},${file}`);

    return;
  }

  symlinkSync(target, join(dir, file));
  g(dir, "add", "--", file);
};

const makeExecutable = (dir: string, file: string) => {
  if (windows) {
    g(dir, "update-index", "--chmod=+x", "--", file);
  } else {
    fs.chmodSync(join(dir, file), 0o755);
  }
};

const scout = Actor.make({
  agent: "directorate_auditor",
  session: SessionIdSchema.make("ses_scout"),
});

const lead = Actor.make({
  agent: "directorate_liaison",
  session: LEAD_SESSION,
});

const refuter = Actor.make({
  agent: "directorate_compliance",
  session: SessionIdSchema.make("ses_ref"),
});

const local = async (dir: string, mode: Mode = "default") =>
  await run(
    createSeal({ mode, owner: lead, repo: dir, target: { kind: "local" } })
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

/** Fixture timestamp. */
const T0 = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

test("only a subsequent successful retry clears a failed question", async () => {
  const seal = await local(repo());

  const fields = {
    agent: "directorate_auditor",
    call: CallIdSchema.make("first"),
    prompt: "question: same",
    startedAt: T0,
  } as const;

  const first = new Dispatch({ ...fields, status: "completed" });

  const failed = new Dispatch({
    ...fields,
    call: CallIdSchema.make("failed"),
    prompt: "question: same\ncheck the guard",
    status: "failed",
  });

  const reviewed = Seal.make({
    ...seal,
    children: [first, failed],
    regions: [],
  });

  assert.deepEqual(failedDispatches(reviewed, emptyLedger), [failed]);
  assert.equal(assess(reviewed, emptyLedger, {}, "normal").status, "partial");
  assert.equal(
    assess(
      Seal.make({
        ...reviewed,
        children: [
          ...reviewed.children,
          new Dispatch({
            ...fields,
            call: CallIdSchema.make("retry"),
            status: "completed",
          }),
        ],
      }),
      emptyLedger,
      {},
      "normal"
    ).status,
    "complete"
  );
});

test("the Liaison's answer settles a twice-failed Auditor question", async () => {
  const seal = await local(repo());

  const failed = new Dispatch({
    agent: "directorate_auditor",
    call: CallIdSchema.make("failed"),
    prompt: "seal: x\nquestion: same\ncheck the guard",
    startedAt: T0,
    status: "failed",
  });

  const reviewed = Seal.make({ ...seal, children: [failed], regions: [] });

  const answered = (text: string) =>
    Ledger.make({
      entries: [],
      notes: [Note.make({ at: T0, by: lead, kind: "answered" as const, text })],
    });

  assert.deepEqual(failedDispatches(reviewed, answered("other")), [failed]);

  const a = assess(reviewed, answered("question: same"), {}, "normal");
  assert.equal(a.status, "complete");
  assert.ok(a.reasons.every((r) => !/unanswered/u.test(r)));
  assert.doesNotMatch(
    renderReport({
      ledger: answered("same"),
      reasons: a.reasons,
      seal: reviewed,
      status: a.status,
    }),
    /did not complete|Unanswered|Outside Containment/u
  );
});

test("re-check: carries an Auditor question the earlier review never answered", async () => {
  const sealed = await local(repo());

  const run1 = {
    agent: "directorate_auditor",
    call: CallIdSchema.make("a1"),
    prompt: "seal: x\nquestion: is div ever called with 0?",
    startedAt: T0,
  } as const;

  const prior = Seal.make({
    ...regions(sealed, () => ({ ownerRead: true, readBy: ["owner"] })),
    children: [
      new Dispatch({ ...run1, status: "failed" }),
      new Dispatch({
        ...run1,
        call: CallIdSchema.make("a2"),
        status: "failed",
      }),
      new Dispatch({
        ...run1,
        call: CallIdSchema.make("s1"),
        prompt: "seal: x\nquestion: still running",
        status: "running",
      }),
      new Dispatch({
        ...run1,
        agent: "directorate_compliance",
        call: CallIdSchema.make("c1"),
        prompt: "seal: x\nentries: [F9]",
        status: "failed",
      }),
    ],
    reportedAt: T0,
  });

  const r = await run(
    recheckSeal({
      ledger: emptyLedger,
      owner: lead,
      prior,
    })
  );

  assert.deepEqual(r.files, []);
  assert.deepEqual(coverageSummary(r.seal).unread, []);
  assert.deepEqual(r.unanswered, [
    "still running",
    "is div ever called with 0?",
  ]);

  const settled = await run(
    recheckSeal({
      ledger: Ledger.make({
        entries: [],
        notes: [
          Note.make({
            at: T0,
            by: lead,
            kind: "answered",
            text: "is div ever called with 0?",
          }),
        ],
      }),
      owner: lead,
      prior,
    })
  );

  assert.deepEqual(settled.unanswered, ["still running"]);
});

const at = (path: string, line: number, side: "new" | "old" = "new") =>
  Anchor.make({
    endLine: line,
    line,
    path,
    side,
  });

const entry = (id: string, o: Partial<Entry> = {}) =>
  Entry.make({
    anchor: at("src/math.ts", 2),
    consequence: "Infinity",
    createdAt: T0,
    evidence: ["src/math.ts:2"],
    id: EntryIdSchema.make(id),
    kind: "defect",
    lens: "correctness",
    quote: "  return a / b",
    raisedBy: scout,
    severity: "minor",
    status: "open",
    title: `title ${id}`,
    trigger: "b=0",
    verdicts: [],
    ...o,
  });

test("a failed Compliance batch is answered once narrowed retries decide every entry on it", async () => {
  const seal = await local(repo());

  const batch = (call: string, ids: string, status: TerminalStatus) =>
    new Dispatch({
      agent: "directorate_compliance",
      call: CallIdSchema.make(call),
      prompt: `seal: ${seal.id}\nentries: [${ids}]`,
      startedAt: T0,
      status,
    });

  const reviewed = Seal.make({
    ...seal,
    children: [
      batch("batch", "F1, F2", "failed"),
      batch("first", "F1", "completed"),
      batch("second", "F2", "completed"),
    ],
    regions: [],
  });

  const confirmed = { status: "confirmed" } as const;

  assert.deepEqual(
    failedDispatches(
      reviewed,
      Ledger.make({
        entries: [entry("F1", confirmed), entry("F2")],
        notes: [],
      })
    ),
    [reviewed.children[0]]
  );
  assert.equal(
    assess(
      reviewed,
      Ledger.make({
        entries: [entry("F1", confirmed), entry("F2", confirmed)],
        notes: [],
      }),
      {},
      "normal"
    ).status,
    "complete"
  );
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

const decodePath = Schema.decodeOption(RepoPath);
const decodeScope = Schema.decodeOption(RepoScope);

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

test("auto target: local changes if any, else the branch against the default branch", async () => {
  const dir = repo();
  g(dir, "checkout", "-q", "-b", "feat");
  write(dir, "src/math.ts", `${MATH}// feat\n`);
  g(dir, "commit", "-qam", "feat");

  const s1 = await run(
    createSeal({
      mode: "default",
      owner: lead,
      repo: dir,
      target: { kind: "auto" },
    })
  );

  assert.match(s1.description, /^branch 1 commit ahead of main \(/u);
  assert.match(readFileSync(await run(diffFile(s1)), "utf-8"), /\+\/\/ feat/u);
  write(dir, "src/new.ts", "export const n = 1\n");

  const s2 = await run(
    createSeal({
      mode: "default",
      owner: lead,
      repo: dir,
      target: { kind: "auto" },
    })
  );

  assert.match(
    s2.description,
    /^branch 1 commit ahead of main plus local changes/u
  );
  const d2 = readFileSync(await run(diffFile(s2)), "utf-8");
  assert.ok(
    d2.includes("+// feat") && d2.includes("+export const n = 1"),
    "branch commits and local edits are both reviewed"
  );
  const dir2 = repo();
  write(dir2, "src/math.ts", "x\n");

  const descriptionResult = await run(
    createSeal({
      mode: "default",
      owner: lead,
      repo: dir2,
      target: { kind: "auto" },
    })
  );

  assert.match(descriptionResult.description, /^local changes/u);

  const s3 = await run(
    createSeal({
      mode: "default",
      owner: lead,
      repo: dir,
      target: { base: "@default", kind: "range" },
    })
  );

  assert.match(s3.description, /^main\.\.\.HEAD/u);
});

test("auto target: without a known default branch, committed work asks for a base instead of sealing local-only", async () => {
  const dir = repo();
  g(dir, "branch", "-m", "main", "trunk");
  g(dir, "checkout", "-q", "-b", "feat");
  write(dir, "src/math.ts", `${MATH}// feat\n`);
  g(dir, "commit", "-qam", "feat");
  write(dir, "package-lock.json", "{ }\n");

  const seal = (target: { kind: "auto" | "local" }) =>
    run(createSeal({ mode: "default", owner: lead, repo: dir, target }));

  await assert.rejects(
    seal({ kind: "auto" }),
    /Cannot find the default branch.*which base.*local scope/u
  );

  const localSeal = await seal({ kind: "local" });
  assert.deepEqual(
    localSeal.files.map((f) => f.path),
    ["package-lock.json"],
    "explicit local still reviews uncommitted changes"
  );

  // Unrelated histories have no merge base: ask, rather than diffing the tips.
  g(dir, "checkout", "-q", "--orphan", "main");
  g(dir, "commit", "-qm", "unrelated");
  g(dir, "checkout", "-q", "feat");
  await assert.rejects(seal({ kind: "auto" }), /share no history/u);

  // Before the first commit, there is no branch to compare: local changes are the target.
  const unborn = mkdtempSync(join(tmpdir(), "directorate-repo-"));
  dirs.push(unborn);
  g(unborn, "init", "-q", "-b", "trunk");
  write(unborn, "a.ts", "export const a = 1\n");

  const first = await run(
    createSeal({
      mode: "default",
      owner: lead,
      repo: unborn,
      target: { kind: "auto" },
    })
  );

  assert.match(first.description, /^local changes/u);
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

test("path policy: symlinked parents withheld; secrets through symlinks, .git, and unignored live files refused", async () => {
  const outside = mkdtempSync(join(tmpdir(), "directorate-out-"));
  dirs.push(outside);
  writeFileSync(join(outside, "a.ts"), "OUTSIDE-SECRET\n");

  const dir = repo({
    ".gitignore": "notes/\nnode_modules/\n",
    "lib/a.ts": "inside\n",
    "src/x.ts": "x\n",
  });

  rmSync(join(dir, "lib"), { recursive: true });
  directoryLink(outside, join(dir, "lib"));
  const seal = await local(dir);

  const blob =
    readFileSync(await run(diffFile(seal)), "utf-8") +
    ((await run(sealedFile(seal, "lib/a.ts"))) ?? "");

  assert.ok(
    !blob.includes("OUTSIDE-SECRET"),
    "never read through a symlinked directory"
  );

  const dir2 = repo({
    ".gitignore": "notes/\nnode_modules/\n",
    "src/x.ts": "x\n",
  });

  write(dir2, ".env", "API_KEY=leak\n");
  mkdirSync(join(dir2, "notes"));
  directoryLink(join(dir2, "src"), join(dir2, "notes/link"));
  write(dir2, "node_modules/lib/index.js", "module.exports = 1\n");
  write(dir2, "wip.ts", "untracked\n");

  const c = await run(
    createSeal({
      mode: "default",
      owner: lead,
      repo: dir2,
      target: { commit: "HEAD", kind: "commit" },
    })
  );

  await assert.rejects(
    run(readable(c, "notes/link/x.ts")),
    /not found at the seal/u,
    "ignored non-dependency files are not readable"
  );
  mkdirSync(join(dir2, "node_modules/evil"), { recursive: true });
  const hiddenLink = "node_modules/evil/link";

  if (windows) {
    directoryLink(join(dir2, ".git"), join(dir2, hiddenLink));
  } else {
    symlinkSync("../../.env", join(dir2, hiddenLink));
  }

  await assert.rejects(
    run(readable(c, windows ? `${hiddenLink}/config` : hiddenLink)),
    /withheld/u,
    "a dependency symlink to a secret is withheld"
  );
  await assert.rejects(run(readable(c, ".git/config")), /withheld/u);
  await assert.rejects(run(readable(c, "wip.ts")), /not found at the seal/u);
  const liveResult = await run(readable(c, "node_modules/lib/index.js"));
  assert.equal(liveResult.live, true);
  // Bun and pnpm link a workspace's packages into a store; git refuses paths beyond the link, so the target is checked.
  write(
    dir2,
    "node_modules/.bun/pkg@1.0.0+abc123/node_modules/pkg/index.js",
    "module.exports = 2\n"
  );
  mkdirSync(join(dir2, "app/node_modules"), { recursive: true });
  directoryLink(
    join(dir2, "node_modules/.bun/pkg@1.0.0+abc123/node_modules/pkg"),
    join(dir2, "app/node_modules/pkg")
  );
  assert.deepEqual(await run(readable(c, "app/node_modules/pkg/index.js")), {
    content: "module.exports = 2\n",
    live: true,
  });
  await assert.rejects(
    run(readable(c, "app/node_modules/pkg/missing.js")),
    /not found/u
  );
});

test("SHA-256 repositories: a first-commit-to-be and a root commit seal against their own empty tree", async () => {
  const dir = mkdtempSync(join(tmpdir(), "directorate-repo-"));
  dirs.push(dir);
  g(dir, "init", "-q", "-b", "main", "--object-format=sha256");
  g(dir, "config", "user.email", "t@e.com");
  g(dir, "config", "user.name", "t");
  write(dir, "a.ts", "export const a = 1\n");
  const unborn = await local(dir);
  assert.deepEqual(
    unborn.files.map((f) => [f.path, f.status]),
    [["a.ts", "added"]]
  );
  assert.equal(
    await run(sealedFile(unborn, "a.ts", "old")),
    undefined,
    "the empty base has no files"
  );
  assert.equal(
    await run(history(unborn, { kind: "log" })),
    "(no committed history)"
  );
  g(dir, "add", ".");
  g(dir, "commit", "-qm", "root");

  const root = await run(
    createSeal({
      mode: "default",
      owner: lead,
      repo: dir,
      target: { commit: "HEAD", kind: "commit" },
    })
  );

  assert.deepEqual(
    root.files.map((f) => [f.path, f.status]),
    [["a.ts", "added"]]
  );
  assert.match(
    (await run(sealedFile(root, "a.ts"))) ?? "",
    /export const a = 1/u
  );
});

test("a shallow boundary is not a root commit when sealing a commit review", async () => {
  const dir = repo({ "gone.txt": "gone\n", "kept.txt": "kept\n" });
  g(dir, "rm", "gone.txt");
  g(dir, "commit", "-qm", "delete a file");
  const shallow = join(dir, "shallow");
  g(dir, "clone", "-q", "--depth=1", pathToFileURL(dir).href, shallow);

  const reviewCommit = () =>
    run(
      createSeal({
        mode: "default",
        owner: lead,
        repo: shallow,
        target: { commit: "HEAD", kind: "commit" },
      })
    );

  await assert.rejects(
    reviewCommit(),
    /first parent is not available.*Deepen/u
  );

  g(shallow, "fetch", "-q", "--deepen=1");
  const seal = await reviewCommit();
  assert.deepEqual(
    seal.files.map((f) => [f.path, f.status]),
    [["gone.txt", "deleted"]]
  );
});

test("range and PR reviews in a shallow clone missing the merge base ask to deepen instead of diffing the tips", async () => {
  const dir = repo();
  g(dir, "checkout", "-q", "-b", "feat");
  write(dir, "src/math.ts", `${MATH}// feat\n`);
  g(dir, "commit", "-qam", "feat");
  g(dir, "checkout", "-q", "main");
  write(dir, "package-lock.json", "{ }\n");
  g(dir, "commit", "-qam", "main moves on");
  const base = g(dir, "rev-parse", "main").trim();
  const head = g(dir, "rev-parse", "feat").trim();
  const shallow = join(dir, "shallow");
  g(
    dir,
    "clone",
    "-q",
    "--depth=1",
    "--no-single-branch",
    pathToFileURL(dir).href,
    shallow
  );

  const metadata = JSON.stringify({
    baseRefName: "main",
    baseRefOid: base,
    headRefName: "feat",
    headRefOid: head,
    number: 7,
    title: "t",
    url: "u",
  });

  const runPr = withGh(`process.stdout.write(${JSON.stringify(metadata)});`);

  const seal = (target: Parameters<typeof createSeal>[0]["target"]) =>
    runPr(createSeal({ mode: "default", owner: lead, repo: shallow, target }));

  await assert.rejects(
    seal({ base: "origin/main", head: "origin/feat", kind: "range" }),
    /merge base of origin\/main and origin\/feat: this shallow clone.*git fetch --deepen/u
  );
  await assert.rejects(
    seal({ kind: "pr", pr: "7" }),
    /merge base of main and feat: this shallow clone.*git fetch --unshallow/u
  );

  g(shallow, "fetch", "-q", "--deepen=1");

  const range = await seal({
    base: "origin/main",
    head: "origin/feat",
    kind: "range",
  });

  assert.deepEqual(
    range.files.map((f) => f.path),
    ["src/math.ts"],
    "only the branch's change, not main's later commit"
  );
  const pr = await seal({ kind: "pr", pr: "7" });
  assert.deepEqual(
    pr.files.map((f) => f.path),
    ["src/math.ts"]
  );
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
  const failingGit = Layer.fresh(Git.layer).pipe(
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

test("store: malformed seals and ledgers are damaged, not defaults", async () => {
  const dir = repo();
  write(dir, "src/math.ts", `${MATH}// edit\n`);
  const seal = await local(dir);
  const file = join(state, seal.id, "seal.json");
  const stored = JSON.parse(readFileSync(file, "utf-8"));
  const { gen: _gen, ...withoutGen } = stored;

  // A non-ISO deadline used to parse as NaN, which made the watchdog report at once.
  const rejectsSeal = async (json: string) => {
    writeFileSync(file, json);
    await assert.rejects(run(loadSeal(seal.id)), /is damaged/u);
  };

  await rejectsSeal(JSON.stringify({ ...stored, deadline: "soon" }));
  await rejectsSeal(JSON.stringify({ ...stored, mode: "fast" }));
  await rejectsSeal(JSON.stringify(withoutGen));
  await rejectsSeal(JSON.stringify([stored]));

  writeFileSync(
    join(state, seal.id, "ledger.json"),
    JSON.stringify({ entries: [{ id: EntryIdSchema.make("F1") }], notes: [] })
  );
  await assert.rejects(
    run(loadLedger(seal.id)),
    /damaged; refusing to treat it as empty/u
  );
  unlinkSync(join(state, seal.id, "ledger.json"));
  await assert.rejects(
    run(Records.use((st) => st.loadLedger(seal.id, { required: true }))),
    /ledger .* missing/u
  );
});

test("worktree read errors fail the capture; withheld files are never read and secrets stay secrets", async () => {
  const dir = repo();
  write(dir, "src/locked.ts", "export const x = 1\n");
  writeFileSync(join(dir, ".env"), Buffer.from([0, 1, 2, 0]));

  const attempted: string[] = [];

  const failReads = Layer.effect(
    FileSystem.FileSystem,
    FileSystem.FileSystem.pipe(
      Effect.map((native) =>
        FileSystem.FileSystem.of({
          ...native,
          readFile: (file) => {
            const name = nodePath.basename(file);

            if (name === "locked.ts" || name === ".env") {
              attempted.push(name);

              return native.readFile(dir);
            }

            return native.readFile(file);
          },
        })
      )
    )
  ).pipe(Layer.provide(NodeFileSystem.layer));

  const layer = testPlatform.pipe(Layer.provide(failReads));

  const capture = (target: Parameters<typeof createSeal>[0]["target"]) =>
    runPromise(
      createSeal({ mode: "full", owner: lead, repo: dir, target }).pipe(
        Effect.provide(layer)
      )
    );

  await assert.rejects(
    capture({ kind: "local" }),
    /Cannot read src\/locked\.ts/u
  );
  rmSync(join(dir, "src/locked.ts"));

  const paths = await capture({ kind: "paths" });
  assert.match(
    present(paths.files.find((f) => f.path === ".env")).excluded ?? "",
    /secret/u
  );

  const report = await run(finalize(paths, emptyLedger, {}));

  assert.match(report.md, /1 changed secret-like file was withheld/u);

  const localSeal = await capture({ kind: "local", paths: [".env"] });
  assert.match(
    present(localSeal.files.find((f) => f.path === ".env")).excluded ?? "",
    /secret/u
  );
  assert.deepEqual(attempted, ["locked.ts"]);
});

test(
  "a 200,000-line addition seals: regions number new lines in one pass",
  { timeout: 60_000 },
  async () => {
    const dir = repo();
    write(
      dir,
      "big.txt",
      `${Array.from({ length: 200_000 }, (_, i) => `line ${i}`).join("\n")}\n`
    );

    const regionsResult = await local(dir);

    const bigRegions = regionsResult.regions.filter(
      (r) => r.file === "big.txt"
    );

    assert.equal(
      bigRegions.length,
      Math.ceil(200_001 / 400),
      "the @@ line plus 200,000 added lines, 400 patch lines per region"
    );
    assert.deepEqual(
      [
        bigRegions[0]?.newStart,
        bigRegions[0]?.newEnd,
        bigRegions[1]?.newStart,
        bigRegions.at(-1)?.newEnd,
      ],
      [1, 399, 400, 200_000]
    );

    // Later chunks render from their own start, numbered as the hunk would number them.
    const mid = present(bigRegions[250]);

    const tail = await run(
      renderRegions(regionsResult, [mid], leadOf(regionsResult))
    );

    assert.deepEqual([mid.newStart, mid.newEnd], [100_000, 100_399]);
    assert.match(tail.text, /^\s+100000 \+line 99999$/mu);
    assert.match(tail.text, /^\s+100399 \+line 100398$/mu);

    const end = await run(
      renderRegions(
        regionsResult,
        [present(bigRegions.at(-1))],
        leadOf(regionsResult)
      )
    );

    assert.match(end.text, /^\s+200000 \+line 199999$/mu);
  }
);

test("mode changes count as drift; binary files compare by bytes", async () => {
  const bin = Buffer.from([0, 1, 2, 255, 254, 0, 9]);
  const dir = repo({ "img.bin": bin, "run.sh": "echo hi\n" });
  write(dir, "run.sh", "echo hello\n");
  write(dir, "img.bin", Buffer.from([0, 255, 128, 0, 7]));
  const seal = await local(dir);
  const unchanged = await run(changesSinceSeal(seal, seal));
  assert.deepEqual(unchanged.listed, [], "binary snapshot equals live bytes");
  const fingerprintResult3 = await run(currentFingerprint(seal));
  assert.equal(fingerprintResult3.fingerprint, seal.fingerprint);
  makeExecutable(dir, "run.sh");
  const fingerprintResult4 = await run(currentFingerprint(seal));
  assert.notEqual(fingerprintResult4.fingerprint, seal.fingerprint);
});

test("a checked-out submodule signs its commit: moving it again after the seal is drift", async () => {
  const sub = repo({ "lib.ts": "a\n" });

  const commit = (c: string) => {
    write(sub, "lib.ts", c);
    g(sub, "commit", "-qam", c);

    return g(sub, "rev-parse", "HEAD").trim();
  };

  const [b, c] = [commit("b\n"), commit("c\n")];
  const dir = repo({ "x.ts": "x\n" });
  g(dir, "clone", "-q", sub, "sub");
  g(join(dir, "sub"), "checkout", "-q", "HEAD~2");
  g(dir, "-c", "advice.addEmbeddedRepo=false", "add", "sub");
  g(dir, "commit", "-qm", "sub at a");
  g(join(dir, "sub"), "checkout", "-q", b);
  const seal = await local(dir);
  assert.notEqual(seal.sigs?.sub, "deleted");
  assert.ok(!seal.deleted.includes("sub"));
  g(join(dir, "sub"), "checkout", "-q", c);
  const cur = await run(currentFingerprint(seal));
  assert.notEqual(cur.fingerprint, seal.fingerprint);
  const moved = await run(changesSinceSeal(seal, cur));
  assert.deepEqual(moved.listed, ["sub"]);
});

// ---------- coverage ----------
test("coverage: size-charged chunks, per-chunk line ranges, owner reads, explicit skips win", async () => {
  const big = `${Array.from(
    { length: 1200 },
    (_, i) => `const v${i} = ${i}`
  ).join("\n")}\n`;

  const dir = repo({ "a.ts": "x\n" });
  write(dir, "big.ts", big);

  const p = await run(
    createSeal({
      mode: "full",
      owner: lead,
      repo: dir,
      target: { kind: "paths", paths: ["big.ts"] },
    })
  );

  assert.equal(nextRegions(p, leadOf(p), {}).picked.length, 2);

  const ex = nextRegions(p, leadOf(p), {
    ids: p.regions.map((r) => r.id),
  });

  assert.deepEqual(
    [ex.picked.length, ex.omitted],
    [2, ["R3", "R4"]],
    "explicit requests report what they leave out"
  );
  const l = await local(dir);
  assert.deepEqual(
    l.regions.map((r) => [r.newStart, r.newEnd]),
    [
      [1, 399],
      [400, 799],
      [800, 1199],
      [1200, 1200],
    ]
  );
  const R1 = [Shown.make({ complete: true, id: "R1", next: 0 })];

  const scouted = markShown(
    l,
    R1,
    readerOf(SessionIdSchema.make("ses_scout"), l.ownerSession)
  );

  assert.equal(
    coverageSummary(scouted).unread.length,
    4,
    "a scout's read does not cover the lead"
  );
  const read = markShown(scouted, R1, leadOf(scouted));
  assert.equal(coverageSummary(read).read, 1);
  assert.deepEqual(
    read.regions[0]?.readBy,
    ["ses_scout", "owner"],
    "readers are sessions, so two of one role each read everything"
  );
  assert.equal(
    nextRegions(
      read,
      readerOf(SessionIdSchema.make("ses_other"), read.ownerSession),
      {}
    ).picked[0]?.id,
    "R1",
    "another reader of the same role still gets R1"
  );
  assert.equal(l.regions[0]?.readBy.length, 0, "the earlier seal is unchanged");
  const cov = coverageSummary(dispose(read, ["R1"], "skipped", "later").seal);
  assert.deepEqual(
    [cov.read, cov.skipped.length],
    [0, 1],
    "an explicit skip overrides the read receipt"
  );
  assert.deepEqual(
    dispose(l, ["R2"], "reviewed", "fine").coerced,
    ["R2"],
    "reviewed needs a reader"
  );
});

test("blank context lines are numbered even when Git is configured to suppress their prefix", async () => {
  const dir = repo({ "sample.txt": "before\n\nold\nafter\n" });
  g(dir, "config", "diff.suppressBlankEmpty", "true");
  write(dir, "sample.txt", "before\n\nnew\nafter\n");

  const seal = await local(dir);
  const { text } = await run(renderRegions(seal, seal.regions, leadOf(seal)));
  assert.match(text, /^\s+3 \+new$/mu);
  assert.equal(present(seal.regions[0]).newEnd, 4);
});

test("renderRegions: old and new line numbers, a byte-bounded page with continuation", async () => {
  const dir = repo();
  write(dir, "src/math.ts", `${MATH}// tail\n`);
  const seal = await local(dir);

  const { text, shown } = await run(
    renderRegions(seal, seal.regions, leadOf(seal))
  );

  assert.deepEqual(shown, [Shown.make({ complete: true, id: "R1", next: 0 })]);
  assert.match(text, /^\s+4 \+\/\/ tail$/mu);
  assert.match(text, /^\s+2\s+2\s+return a \/ b$/mu);

  // Three bytes a character: a character budget would let this page run past OpenCode's 50 KiB cut.
  const wide = `${Array.from(
    { length: 300 },
    (_, i) => `const v${i} = "${"€".repeat(900)}"`
  ).join("\n")}\n`;

  const dir2 = repo({ "a.ts": "x\n" });
  write(dir2, "w.ts", wide);

  const p = await run(
    createSeal({
      mode: "full",
      owner: lead,
      repo: dir2,
      target: { kind: "paths", paths: ["w.ts"] },
    })
  );

  const first = await run(renderRegions(p, p.regions, leadOf(p)));
  assert.ok(
    Buffer.byteLength(first.text) <= OUTPUT_MAX_BYTES + 500,
    `${Buffer.byteLength(first.text)}`
  );
  const [firstRegion] = first.shown;
  assert.equal(firstRegion?.complete, false);

  const p2 = regions(p, (_, i) =>
    i ? {} : { offsets: { owner: firstRegion.next } }
  );

  const second = await run(renderRegions(p2, p2.regions, leadOf(p2)));
  assert.match(second.text, /continued from body line/u);
  const one = "y".repeat(150_000);
  const dir3 = repo({ "a.ts": "x\n" });
  write(dir3, "one.json", `${one}\n`);

  const p3 = await run(
    createSeal({
      mode: "full",
      owner: lead,
      repo: dir3,
      target: { kind: "paths", paths: ["one.json"] },
    })
  );

  const r3 = await run(renderRegions(p3, p3.regions, leadOf(p3)));
  assert.ok(
    Buffer.byteLength(r3.text) <= OUTPUT_MAX_BYTES + 500,
    "a long line is paged, not dumped"
  );
  assert.match(r3.text, /↪ y{100}/u, "continuation segments");
  assert.equal(
    r3.shown[0]?.complete,
    false,
    "a region is complete only when every segment was shown"
  );

  const pages = await run(
    Effect.gen(function* countPages() {
      let paged = markShown(p3, r3.shown, leadOf(p3));
      let pageCount = 1;

      for (let done = false; !done && pageCount < 10; pageCount += 1) {
        const r = yield* renderRegions(paged, paged.regions, leadOf(paged));
        const [receipt] = r.shown;
        assert.ok(receipt);
        done = receipt.complete;
        paged = markShown(paged, r.shown, leadOf(paged));
      }

      return pageCount;
    })
  );

  assert.ok(pages >= 3 && pages < 10, `paged in ${pages} calls`);
  const rl = await run(readLines(p3, "one.json", "new"));
  assert.match(rl, /only the first \d+ are shown/u);
  assert.ok(
    Buffer.byteLength(await run(readLines(p, "w.ts", "new"))) <=
      OUTPUT_MAX_BYTES + 500,
    "directorate_read pages by bytes too"
  );
  const short = `${Array.from({ length: 3000 }, () => "x").join("\n")}\n`;
  write(dir3, "short.ts", short);

  const p4 = await run(
    createSeal({
      mode: "full",
      owner: lead,
      repo: dir3,
      target: { kind: "paths", paths: ["short.ts"] },
    })
  );

  const many = await run(renderRegions(p4, p4.regions, leadOf(p4)));
  assert.ok(
    many.text.split("\n").length <= OUTPUT_MAX_LINES + 20,
    "and by lines"
  );
});

// ---------- quotes and evidence ----------
test("quotes: exact lines pass and snap to the real line; fragments and hallucinations fail", async () => {
  const dir = repo();
  write(
    dir,
    "src/math.ts",
    `${MATH}\n\n\n\n\n\nexport const z = div(1, 0)\n}\n`
  );
  const seal = await local(dir);
  assert.deepEqual(
    await run(
      checkQuote(seal, at("src/math.ts", 10), "export const z = div(1, 0)")
    ),
    at("src/math.ts", 10)
  );

  const lineResult = await run(
    checkQuote(seal, at("src/math.ts", 8), "export const z = div(1, 0)")
  );

  assert.equal(lineResult.line, 10, "snapped");
  await assert.rejects(
    run(checkQuote(seal, at("src/math.ts", 11), "}")),
    /too short/u,
    "a lone brace identifies nothing"
  );
  await assert.rejects(
    run(checkQuote(seal, at("src/math.ts", 10), "div(1, 0)")),
    /fragment/u
  );
  await assert.rejects(
    run(checkQuote(seal, at("src/math.ts", 1), "b: number) {\nreturn a /")),
    /fragment/u
  );
  await assert.rejects(
    run(checkQuote(seal, at("src/math.ts", 10), "return a % b")),
    /does not appear/u
  );
  await assert.rejects(
    run(checkQuote(seal, at("src/math.ts", 1), "export const z = div(1, 0)")),
    /appears at line 10/u
  );

  const multi = await run(
    checkQuote(
      seal,
      at("src/math.ts", 1),
      "export function div(a: number, b: number) {\n  return a / b"
    )
  );

  assert.deepEqual([multi.line, multi.endLine], [1, 2]);
});

test("evidence: sealed files, ignored dependencies, URLs; paths normalized; bad refs rejected", async () => {
  const dir = repo({ ".gitignore": "node_modules/\n", "src/math.ts": MATH });
  write(dir, "src/math.ts", "export const z = 1\n");
  write(dir, "node_modules/lib/index.js", "module.exports = 1\n");
  const seal = await local(dir);

  const ok = await run(
    checkEvidence(seal, [
      "./src/math.ts:1",
      "node_modules/lib/index.js:1",
      "https://example.com/doc",
    ])
  );

  assert.deepEqual(ok, [
    "src/math.ts:1",
    "node_modules/lib/index.js:1",
    "https://example.com/doc",
  ]);

  const bad = [
    "src/math.ts:99",
    "nope.ts:1",
    "garbage",
    "../x:1",
    "src/math.ts:2-1",
  ];

  await assert.rejects(
    run(checkEvidence(seal, bad)),
    (e: Error) =>
      bad.every((ref) => e.message.includes(`${ref}:`)) &&
      /line outside file/u.test(e.message) &&
      /invalid line range/u.test(e.message)
  );
  // Agents add side markers and notes; the rejection says what to drop.
  await assert.rejects(
    run(checkEvidence(seal, ["src/math.ts:1 (old)"])),
    /no side marker such as \(old\).*notes such as "none: searched …" go in trigger, brief, or rationale/u
  );
  // math.ts shrank to one line; its removed lines are still evidence on the base side.
  assert.deepEqual(await run(checkEvidence(seal, ["src/math.ts:3"])), [
    "src/math.ts:3",
  ]);
  assert.deepEqual(
    [...depsOf(entry("F1", { evidence: ["./src/a.ts:5"] }))].toSorted(),
    ["src/a.ts", "src/math.ts"]
  );
});

test("listings: worktree seals list what was sealed; dependency directories list one level from disk with link targets", async () => {
  const dir = repo({
    ".gitignore": "node_modules/\n",
    "old.ts": "x\n",
    "src/math.ts": MATH,
  });

  write(dir, "src/new.ts", "export const n = 1\n");
  rmSync(join(dir, "old.ts"));
  const seal = await local(dir);
  // Edits after sealing are not what directorate_read reads, so they are not listed either.
  write(dir, "src/later.ts", "later\n");
  rmSync(join(dir, "src/new.ts"));
  assert.match(
    await run(listFiles(seal)),
    /^3 files at the seal\n\.gitignore\nsrc\/math\.ts\nsrc\/new\.ts$/u
  );
  assert.match(
    await run(listFiles(seal, "src")),
    /^2 files under src at the seal\nsrc\/math\.ts\nsrc\/new\.ts$/u
  );

  // Bun and pnpm link packages into a store whose names cannot be guessed; a listing shows where each link goes.
  write(
    dir,
    "node_modules/.bun/pkg@1.0.0+abc123/node_modules/pkg/index.js",
    "module.exports = 1\n"
  );
  write(
    dir,
    "node_modules/.bun/pkg@1.0.0+abc123/node_modules/pkg/.env",
    "KEY=1\n"
  );
  mkdirSync(join(dir, "app/node_modules"), { recursive: true });
  directoryLink(
    join(dir, "node_modules/.bun/pkg@1.0.0+abc123/node_modules/pkg"),
    join(dir, "app/node_modules/pkg")
  );
  const links = await run(listFiles(seal, "app/node_modules"));
  assert.match(
    links,
    /^1 entries in app\/node_modules · installed dependency directory on disk, not part of the sealed change; one level\n/u
  );
  assert.match(
    links,
    /^pkg\/ -> node_modules\/\.bun\/pkg@1\.0\.0\+abc123\/node_modules\/pkg$/mu
  );
  const pkg = await run(listFiles(seal, "app/node_modules/pkg"));
  assert.match(
    pkg,
    /^2 entries in app\/node_modules\/pkg \(resolves to node_modules\/\.bun\/pkg@1\.0\.0\+abc123\/node_modules\/pkg\)/u
  );
  assert.match(pkg, /^\.env {2}\(withheld\)$/mu);
  assert.match(pkg, /^index\.js$/mu);
  directoryLink(nodePath.dirname(dir), join(dir, "node_modules/up"));
  assert.match(
    await run(listFiles(seal, "node_modules")),
    /^up\/ -> \(outside the repository\)$/mu,
    "a link to the repository's parent is outside it"
  );

  const liveResult2 = await run(
    readable(seal, "app/node_modules/pkg/index.js")
  );

  assert.equal(liveResult2.live, true);
  await assert.rejects(
    run(listFiles(seal, "node_modules/missing")),
    /not found \(installed dependencies: directorate_ls lists a dependency directory\)/u
  );
  await assert.rejects(
    run(readable(seal, "app/node_modules/pkg/nope.js")),
    /directorate_ls lists a dependency directory/u
  );
});

// ---------- ledger rules ----------
test("verdict rules: lead decides only minor entries by others; refuter decides the rest; authors may withdraw", () => {
  const F1 = entry("F1");
  const F2 = entry("F2", { severity: "important" });
  const F3 = entry("F3", { raisedBy: lead });
  const F4 = entry("F4", { status: "refuted" });
  const ledger: Ledger = Ledger.make({ entries: [F1, F2, F3, F4], notes: [] });

  const v = (
    e: Entry,
    by: Actor,
    verdict: Verdict["verdict"],
    extra: Partial<Verdict> = {}
  ) => verdictError(e, by, { evidence: ["a:1"], verdict, ...extra }, ledger);

  const lead2 = Actor.make({
    agent: "directorate_liaison",
    session: SessionIdSchema.make("ses_other"),
  });

  assert.equal(v(F1, lead, "confirmed"), undefined);
  assert.match(
    v(F1, lead, "confirmed", { severity: "important" }) ?? "",
    /only as minor/u
  );
  assert.match(v(F2, lead, "confirmed") ?? "", /needs directorate_compliance/u);
  assert.match(
    v(F2, lead, "refuted") ?? "",
    /needs directorate_compliance/u,
    "lead cannot bury an important entry"
  );
  assert.match(
    v(F2, lead, "duplicate", { of: EntryIdSchema.make("F1") }) ?? "",
    /needs directorate_compliance/u
  );
  assert.equal(v(F2, refuter, "confirmed"), undefined);
  assert.match(
    v(F1, scout, "refuted") ?? "",
    /Only directorate_liaison or directorate_compliance/u
  );
  assert.match(v(F3, lead2, "confirmed") ?? "", /only directorate_compliance/u);
  assert.match(v(F3, lead, "confirmed") ?? "", /raised in this session/u);
  assert.equal(
    v(F3, lead, "refuted"),
    undefined,
    "authors may withdraw their own open entries"
  );
  assert.match(
    v(F4, lead, "confirmed") ?? "",
    /Only directorate_compliance may re-decide/u
  );
  assert.equal(v(F4, refuter, "confirmed"), undefined);
  assert.match(
    v(F1, lead, "duplicate", { of: EntryIdSchema.make("F4") }) ?? "",
    /only of open or confirmed/u
  );
  assert.match(
    verdictError(F1, lead, { evidence: [], verdict: "refuted" }, ledger) ?? "",
    /counterevidence/u
  );
});

test("severity follows the current generation: a reopened upgraded entry still needs the refuter", () => {
  const F1 = entry("F1", {
    status: "confirmed",
    verdicts: [
      Verdict.make({
        at: T0,
        by: refuter,
        evidence: ["a:1"],
        rationale: "",
        severity: "blocking",
        verdict: "confirmed",
      }),
    ],
  });

  assert.equal(currentSeverity(F1), "blocking");
  const R1 = reopen(F1, "code changed");
  assert.deepEqual(
    [R1.status, R1.severity, R1.verdicts.length, present(R1.history).length],
    ["open", "blocking", 0, 1]
  );
  assert.equal(F1.status, "confirmed", "the earlier entry is unchanged");
  assert.match(
    verdictError(
      R1,
      lead,
      { evidence: ["a:1"], verdict: "confirmed" },
      Ledger.make({ entries: [R1], notes: [] })
    ) ?? "",
    /needs directorate_compliance/u
  );
});

test("duplicates: merged claims never raise a verified severity; orphans stay unresolved", () => {
  const F1 = entry("F1", {
    status: "confirmed",
    verdicts: [
      Verdict.make({
        at: T0,
        by: refuter,
        evidence: ["a:1"],
        rationale: "",
        severity: "minor",
        verdict: "confirmed",
      }),
    ],
  });

  const F2 = entry("F2", {
    severity: "blocking",
    status: "duplicate",
    verdicts: [
      Verdict.make({
        at: T0,
        by: refuter,
        evidence: ["a:1"],
        of: EntryIdSchema.make("F1"),
        rationale: "",
        verdict: "duplicate",
      }),
    ],
  });

  const F3 = entry("F3", { status: "refuted" });

  const F4 = entry("F4", {
    status: "duplicate",
    verdicts: [
      Verdict.make({
        at: T0,
        by: lead,
        evidence: ["a:1"],
        of: EntryIdSchema.make("F3"),
        rationale: "",
        verdict: "duplicate",
      }),
    ],
  });

  const ledger: Ledger = Ledger.make({ entries: [F1, F2, F3, F4], notes: [] });
  assert.equal(currentSeverity(F1), "minor");
  assert.deepEqual(
    unresolved(ledger).map((e) => e.id),
    ["F4"]
  );

  const seal = bareSeal({ createdAt: T0, deadline: T0 });

  const md = renderReport({ ledger, reasons: [], seal, status: "complete" });
  assert.match(
    md,
    /Directorate Directive: <Minor Revisions\/Tolerated with Notes>/u
  );
  assert.match(
    md,
    /merged claims of higher severity \(unverified\): F2 blocking/u
  );
});

// ---------- freshness and refresh ----------
test("freshness: committing the reviewed change is not drift; a real edit is; withheld files count by name, never by content", async () => {
  const dir = repo();
  write(dir, "src/math.ts", `${MATH}export const z = 1\n`);
  const seal = await local(dir);
  g(dir, "add", "-A");
  const fingerprintResult5 = await run(currentFingerprint(seal));
  assert.equal(fingerprintResult5.fingerprint, seal.fingerprint, "staging");
  g(dir, "commit", "-qm", "wip");
  const fingerprintResult6 = await run(currentFingerprint(seal));
  assert.equal(fingerprintResult6.fingerprint, seal.fingerprint, "committing");
  write(dir, ".env", "X=1\n");
  const withSecret = await run(currentFingerprint(seal));
  assert.notEqual(
    withSecret.fingerprint,
    seal.fingerprint,
    "adding a withheld file after the seal is drift"
  );
  const secret = await run(changesSinceSeal(seal, withSecret));
  assert.deepEqual(secret.listed, [".env"]);
  write(dir, ".env", "X=2\n");
  const rewritten = await run(currentFingerprint(seal));
  assert.equal(
    rewritten.fingerprint,
    withSecret.fingerprint,
    "secret files are not read, even for hashing"
  );

  const refreshed = await run(
    refreshSeal(seal, emptyLedger).pipe(Effect.map((r) => r.seal))
  );

  assert.equal(refreshed.sigs?.[".env"], "withheld");
  assert.match(
    assess(
      regions(refreshed, () => ({ ownerRead: true })),
      emptyLedger,
      {},
      "normal"
    ).reasons.join(","),
    /secret-like file was withheld/u
  );
  rmSync(join(dir, ".env"));
  const removed = await run(currentFingerprint(seal));
  assert.equal(
    removed.fingerprint,
    seal.fingerprint,
    "removing it again restores the sealed state"
  );
  write(dir, "package-lock.json", '{"v":3}\n');
  const fingerprintResult8 = await run(currentFingerprint(seal));
  assert.notEqual(
    fingerprintResult8.fingerprint,
    seal.fingerprint,
    "a lockfile bump after the seal is drift"
  );
  write(dir, "package-lock.json", "{}\n");
  write(dir, "src/math.ts", "changed\n");
  const fingerprintResult9 = await run(currentFingerprint(seal));
  assert.notEqual(fingerprintResult9.fingerprint, seal.fingerprint);
});

test("worktree refresh: new generation, @@-aligned regions, removed '--' lines intact, reopen on verifier evidence", async () => {
  const dir = repo({
    "q.sql": "select 1;\n-- keep me\n-- drop me\n",
    "src/gone.ts": "x\n",
    "src/guard.ts": "export const ok = true\n",
    "src/math.ts": MATH,
  });

  write(dir, "src/math.ts", `${MATH}export const z = 1\n`);
  write(dir, "q.sql", "select 2;\n-- keep me\n-- drop me\n");
  const seal = await local(dir);

  const ledger: Ledger = Ledger.make({
    entries: [
      entry("F1", {
        evidence: ["src/math.ts:4"],
        status: "confirmed",
        verdicts: [
          Verdict.make({
            at: T0,
            by: refuter,
            evidence: ["src/math.ts:2"],
            rationale: "",
            verdict: "confirmed",
          }),
        ],
      }),
      entry("F2", {
        anchor: at("src/zzz.ts", 1),
        evidence: ["src/other.ts:1"],
        status: "confirmed",
        verdicts: [
          Verdict.make({
            at: T0,
            by: refuter,
            evidence: ["src/guard.ts:1"],
            rationale: "",
            verdict: "confirmed",
          }),
        ],
      }),
    ],
    notes: [],
  });

  write(dir, "src/guard.ts", "export const ok = false\n");
  write(dir, "q.sql", "select 2;\n-- keep me\n");
  unlinkSync(join(dir, "src/gone.ts"));

  // refreshSeal re-captures; the door saves what it hands back.
  const r = await run(
    refreshSeal(seal, ledger).pipe(
      Effect.tap((next) =>
        store.pipe(Effect.flatMap((st) => st.saveBoth(next.seal, next.ledger)))
      )
    )
  );

  assert.deepEqual(r.files.toSorted(), [
    "q.sql",
    "src/gone.ts",
    "src/guard.ts",
  ]);
  assert.deepEqual(
    r.reopened,
    ["F2"],
    "verifier evidence in guard.ts reopens F2"
  );
  assert.equal(r.seal.gen, 1);
  assert.ok(r.seal.deleted.includes("src/gone.ts"));
  const text = readFileSync(await run(diffFile(r.seal)), "utf-8");
  assert.match(
    text,
    /^--- drop me$/mu,
    "a removed '-- ' line is not rewritten as a header"
  );
  const lines = text.split("\n");

  for (const reg of r.newRegions) {
    assert.match(
      lines[reg.patchStart - 1] ?? "",
      /^@@/u,
      `${reg.id} starts on its hunk header`
    );
  }

  assert.ok(
    fs.existsSync(await run(diffFile(seal))),
    "the previous generation is kept"
  );
  const refreshesResult = await run(loadSeal(seal.id));
  assert.equal(refreshesResult.refreshes, 1);
});

test("range: base moved to head is stale; refresh rebuilds the empty target diff and reopens findings outside it", async () => {
  const dir = repo();
  g(dir, "checkout", "-q", "-b", "feat");
  write(
    dir,
    "src/math.ts",
    "export function div(a: number, b: number) {\n  return Math.floor(a / b)\n}\n"
  );
  g(dir, "commit", "-qam", "floor");

  const seal = await run(
    createSeal({
      mode: "default",
      owner: lead,
      repo: dir,
      target: { base: "main", head: "feat", kind: "range" },
    })
  );

  g(dir, "checkout", "-q", "main");
  g(dir, "merge", "-q", "--ff-only", "feat");
  g(dir, "checkout", "-q", "feat");

  const ledger: Ledger = Ledger.make({
    entries: [
      entry("F1", {
        quote: "  return Math.floor(a / b)",
        status: "confirmed",
        verdicts: [
          Verdict.make({
            at: T0,
            by: refuter,
            evidence: ["src/math.ts:2"],
            rationale: "",
            verdict: "confirmed",
          }),
        ],
      }),
    ],
    notes: [],
  });

  const s0 = await run(loadSeal(seal.id));

  // finalize renders; the door publishes what it hands back.
  const { md } = await run(
    finalize(s0, ledger, {}).pipe(
      Effect.tap((filed) =>
        store.pipe(Effect.flatMap((st) => st.publish(filed.seal, filed.md)))
      )
    )
  );

  assert.match(md, /status: \*\*stale\*\*/u);
  const reported = await run(loadSeal(seal.id));
  const directive = present(reported.directive);
  assert.equal(directive.status, "stale");
  assert.ok(
    directive.reasons.some((reason) => reason.includes("code changed"))
  );
  const r = await run(refreshSeal(seal, ledger));
  assert.equal(r.seal.regions.length, 0);
  assert.deepEqual(r.reopened, ["F1"]);
  assert.match(
    present(r.ledger.entries[0]).staleReason ?? "",
    /no longer part of the change/u
  );
  assert.equal(
    present(ledger.entries[0]).status,
    "confirmed",
    "the ledger passed in is unchanged"
  );
});

test("a file renamed from a secret path stays withheld: no diff content, no snapshot", async () => {
  const dir = repo({ ".env": "TOKEN=renamed-secret\n", "src/math.ts": MATH });
  g(dir, "mv", ".env", "config.txt");
  const seal = await local(dir);
  const f = present(seal.files.find((x) => x.path === "config.txt"));
  assert.deepEqual(
    [f.oldPath, f.excluded],
    [".env", "[REDACTED] secret-like path: content withheld"]
  );
  assert.ok(
    !readFileSync(await run(diffFile(seal)), "utf-8").includes("renamed-secret")
  );
  assert.equal(await run(sealedFile(seal, "config.txt")), undefined);
  assert.ok(!fs.existsSync(join(state, seal.id, "snapshot", "config.txt")));
  assert.doesNotMatch(
    await run(grepSealed(seal, "renamed-secret")),
    /config\.txt/u
  );
});

test("a committed rename from a secret path stays withheld from read, grep, ls, and history", async () => {
  const dir = repo({ ".env": "TOKEN=renamed-secret\n", "src/math.ts": MATH });
  g(dir, "mv", ".env", "config.txt");
  g(dir, "commit", "-qm", "rename");

  const c = await run(
    createSeal({
      mode: "default",
      owner: lead,
      repo: dir,
      target: { commit: "HEAD", kind: "commit" },
    })
  );

  await assert.rejects(run(readable(c, "config.txt")), /withheld/u);
  assert.equal(await run(sealedFile(c, "config.txt")), undefined);
  assert.doesNotMatch(
    await run(grepSealed(c, "renamed-secret")),
    /config\.txt/u
  );
  assert.match(await run(listFiles(c)), /config\.txt {2}\(withheld\)/u);
  await assert.rejects(
    run(history(c, { kind: "blame", path: "config.txt" })),
    /withheld/u
  );
  await assert.rejects(
    run(history(c, { kind: "show", path: "config.txt", rev: "HEAD" })),
    /withheld/u
  );
  const other = await run(readable(c, "src/math.ts"));
  assert.match(other.content, /export/u, "other files stay readable");
});

test("range refresh deltas withhold secrets", async () => {
  const dir = repo();
  g(dir, "checkout", "-q", "-b", "feat");
  write(dir, "src/math.ts", "x\n");
  g(dir, "commit", "-qam", "a");

  const s = await run(
    createSeal({
      mode: "default",
      owner: lead,
      repo: dir,
      target: { base: "main", head: "feat", kind: "range" },
    })
  );

  write(dir, ".env", "API_KEY=leakme\n");
  g(dir, "add", "-A");
  g(dir, "commit", "-qm", "b");
  const r = await run(refreshSeal(s, emptyLedger));
  assert.ok(r.files.includes(".env"));
  assert.ok(
    !readFileSync(await run(diffFile(r.seal)), "utf-8").includes("leakme")
  );
});

// ---------- budget, report ----------
test("budget: drain is at least 20% and up to 6 minutes; lock at deadline", async () => {
  const cases = [
    [20, 13, "normal"],
    [20, 14.5, "drain"],
    [60, 49, "drain"],
    [20, 20.1, "locked"],
  ] as const;

  await runPromise(
    Effect.gen(function* testBudget() {
      for (const [minutes, elapsed, phase] of cases) {
        const window = Window.open(T0, minutes);
        yield* TestClock.setTime(DateTime.toEpochMillis(T0) + elapsed * 60_000);
        assert.equal((yield* budget(window)).phase, phase);
      }
    }).pipe(Effect.provide(TestClock.layer()))
  );
});

test("render: one bulk disposition's note appears once, its files capped, and the Directive stays under the output limit", async () => {
  const dir = repo();
  write(dir, "src/math.ts", `${MATH}// x\n`);
  const sealed = await local(dir);
  const first = present(sealed.regions[0]);
  const note = `Generated fixtures; skimmed for shape only. ${"x".repeat(600)}`;

  const seal = Seal.make({
    ...sealed,
    regions: Array.from({ length: 200 }, (_, i) =>
      Region.make({
        ...first,
        disposition: "skimmed",
        file: `src/gen/f${i % 50}.ts`,
        id: `r${i}`,
        newEnd: 10 * i + 5,
        newStart: 10 * i + 1,
        note,
      })
    ),
  });

  const out = renderReport({
    ledger: emptyLedger,
    seal,
    ...assess(seal, emptyLedger, {}, "normal"),
  });

  assert.equal(out.split(note).length, 2);
  assert.match(
    out,
    /- skimmed only: Generated fixtures[^\n]*`src\/gen\/f0\.ts` lines 1-5, 501-505, 1001-1005, 1501-1505;[^\n]*; and 30 more files\n/u
  );
  assert.ok(Buffer.byteLength(out) < OUTPUT_MAX_BYTES);
  assert.ok(out.split("\n").length < OUTPUT_MAX_LINES);
  assert.match(out, /Export this review/u);
});

test("assess and render: skips make it partial; orphan duplicates count; refuted important candidates are listed", async () => {
  const dir = repo();
  write(dir, "src/math.ts", `${MATH}// x\n`);
  const sealed = await local(dir);

  const skipped = regions(sealed, () => ({
    disposition: "skipped",
    note: "out of time",
  }));

  const a = assess(skipped, emptyLedger, {}, "normal");
  assert.equal(a.status, "partial");
  assert.match(
    renderReport({ ledger: emptyLedger, seal: skipped, ...a }),
    /<Provisional\/Incomplete> — No Confirmed Issues[\s\S]*skipped: out of time/u
  );
  const seal = regions(sealed, () => ({ ownerRead: true }));

  const ledger: Ledger = Ledger.make({
    entries: [
      entry("F1", {
        brief: "Check `source`.\n\n- Keep the original scope.",
        severity: "important",
        status: "confirmed",
        verdicts: [
          Verdict.make({
            at: T0,
            by: refuter,
            evidence: ["src/math.ts:2"],
            rationale: "r",
            severity: "blocking",
            verdict: "confirmed",
          }),
        ],
      }),
      entry("F2"),
      entry("F3", {
        severity: "important",
        status: "refuted",
        verdicts: [
          Verdict.make({
            at: T0,
            by: refuter,
            evidence: ["src/math.ts:1"],
            rationale: "guarded by caller",
            verdict: "refuted",
          }),
        ],
      }),
      entry("F4", {
        status: "duplicate",
        verdicts: [
          Verdict.make({
            at: T0,
            by: lead,
            evidence: ["src/math.ts:2"],
            of: EntryIdSchema.make("F3"),
            rationale: "",
            verdict: "duplicate",
          }),
        ],
      }),
      entry("F5", { severity: "important", status: "confirmed" }),
    ],
    notes: [
      Note.make({
        at: T0,
        by: lead,
        kind: "unanswered",
        text: "security auditor timed out",
      }),
    ],
  });

  const b = assess(seal, ledger, {}, "normal");
  assert.match(b.reasons.join(","), /2 leads unverified/u);
  const md = renderReport({ ledger, seal, ...b });
  assert.match(
    md,
    /\*\*Directorate Directive: <Hold\/Blocking — Do Not Merge>\*\* · status: \*\*partial\*\*/u
  );
  assert.match(md, /### Unverified Leads[\s\S]*title F2[\s\S]*title F4/u);
  assert.ok(
    md.includes(
      "   - **Technical brief:**\n\n     Check `source`.\n\n     - Keep the original scope.\n\n2. **[Important] title F5**"
    )
  );
  assert.doesNotMatch(md, /<\/?(?:details|summary)>/u);
  assert.match(
    md,
    /### Refuted blocking\/important candidates \(cleared by Compliance\)[\s\S]*title F3[\s\S]*guarded by caller/u
  );
  assert.equal(assess(seal, emptyLedger, {}, "normal").status, "complete");
  assert.equal(
    assess(seal, emptyLedger, { unverified: "gh failed" }, "normal").status,
    "partial"
  );
  assert.equal(
    assess(seal, emptyLedger, { stale: ["a"] }, "normal").status,
    "stale"
  );
});

// ---------- sealed search and history ----------
test("grepSealed: sealed head for commit targets, hides secrets, translates \\|", async () => {
  const dir = repo({
    ".env": "needle=secret\n",
    "src/a.ts": "const needle = 1\nconst pin = 2\n",
  });

  write(dir, "src/a.ts", "const other = 1\n");

  const seal = await run(
    createSeal({
      mode: "default",
      owner: lead,
      repo: dir,
      target: { commit: "HEAD", kind: "commit" },
    })
  );

  const out = await run(grepSealed(seal, "needle\\|pin"));
  assert.match(out, /src\/a.ts:1:const needle = 1/u);
  assert.match(out, /src\/a.ts:2:const pin = 2/u);
  assert.match(out, /translated/u);
  assert.ok(!out.includes("secret"));
});

test("history: log, blame, show with fixed arguments; secrets and option injection refused", async () => {
  const dir = repo({ "config/master.key": "k\n", "src/a.ts": "a\n" });
  write(dir, "src/a.ts", "b\n");
  g(dir, "commit", "-qam", "second commit");

  const seal = await run(
    createSeal({
      mode: "default",
      owner: lead,
      repo: dir,
      target: { commit: "HEAD", kind: "commit" },
    })
  );

  assert.match(
    await run(history(seal, { kind: "log", path: "src/a.ts" })),
    /second commit/u
  );
  assert.match(
    await run(history(seal, { kind: "blame", path: "src/a.ts" })),
    /\) b$/mu
  );
  assert.match(
    await run(history(seal, { kind: "show", rev: "HEAD" })),
    /second commit/u
  );
  await assert.rejects(
    run(
      history(seal, { kind: "show", path: "config/master.key", rev: "HEAD" })
    ),
    /withheld/u
  );
  await assert.rejects(
    run(history(seal, { kind: "show", rev: "--output=/tmp/x" })),
    /Invalid revision/u
  );
});

// ---------- round 3 regressions ----------
test("paths mode: unchanged committed files render, read, and anchor; '.' and no paths mean the whole repo", async () => {
  const dir = repo({
    "lib/b.ts": "export const b = 1\n",
    "src/keep.ts": "export const keep = 1\nexport const two = 2\n",
  });

  write(dir, "lib/b.ts", "export const b = 2\n");

  const checkPaths = async (paths?: string[]) => {
    const s = await run(
      createSeal({
        mode: "full",
        owner: lead,
        repo: dir,
        target: { kind: "paths", paths },
      })
    );

    const keep = present(s.regions.find((r) => r.file === "src/keep.ts"));
    const { text, shown } = await run(renderRegions(s, [keep], leadOf(s)));
    assert.match(
      text,
      /1 export const keep = 1\n\s+2 export const two = 2/u,
      `rendered for paths=${JSON.stringify(paths)}`
    );
    assert.equal(shown[0]?.complete, true);
    assert.equal(
      present(s.files.find((f) => f.path === "src/keep.ts")).status,
      "unchanged"
    );
    assert.match(
      await run(readLines(s, "src/keep.ts", "new")),
      /export const two = 2/u
    );
    assert.ok(
      await run(checkQuote(s, at("src/keep.ts", 2), "export const two = 2"))
    );
    assert.match(
      (await run(sealedFile(s, "lib/b.ts"))) ?? "",
      /b = 2/u,
      "changed files come from the snapshot"
    );
  };

  await checkPaths();
  await checkPaths(["."]);
  await checkPaths(["src", "lib"]);
});

test("secret filter: data files withheld, source files reviewed; a changed secret file makes the review partial", async () => {
  for (const p of [
    "config/secrets.yaml",
    "secrets.json",
    ".envrc",
    "prod.tfvars",
    "terraform.tfstate",
    "credentials.json",
    "config/master.key",
    "app/.env.local",
  ]) {
    assert.ok(isSecret(p), p);
  }

  for (const p of [
    "src/secrets.ts",
    "app/models/secret.rb",
    "lib/client_secret.go",
    "src/auth/credentials.ts",
    "tests/secret.spec.ts",
    ".env.example",
  ]) {
    assert.ok(!isSecret(p), p);
  }

  const dir = repo({
    "config/secrets.yaml": "a: 1\n",
    "src/secrets.ts": "export const x = 1\n",
  });

  write(dir, "src/secrets.ts", 'export const x = "hard-coded"\n');
  write(dir, "config/secrets.yaml", "a: 2\n");
  const seal = regions(await local(dir), () => ({ ownerRead: true }));
  assert.ok(
    seal.regions.some((r) => r.file === "src/secrets.ts"),
    "source named 'secrets' is reviewed"
  );
  const a = assess(seal, emptyLedger, {}, "normal");
  assert.equal(a.status, "partial");
  assert.match(a.reasons.join(","), /secret-like file was withheld/u);
  // Withheld under the lockfile reason, yet its old name is a secret: counted by path, not by the reason's wording.
  const moved = repo({ "config/secrets.yaml": "token: abc123\n" });
  g(moved, "mv", "config/secrets.yaml", "yarn.lock");
  const m = await local(moved);
  assert.deepEqual(
    m.files.map((f) => [f.path, f.oldPath, f.excluded]),
    [
      [
        "yarn.lock",
        "config/secrets.yaml",
        "lockfile: review the manifest change instead",
      ],
    ]
  );
  assert.match(
    assess(m, emptyLedger, {}, "normal").reasons.join(","),
    /1 changed secret-like file was withheld/u
  );
});

test("history: directory paths and pathspec magic cannot reach withheld files", async () => {
  const dir = repo({
    "config/app.ts": "x\n",
    "config/secrets.yaml": "token: abc123\n",
  });

  write(dir, "config/secrets.yaml", "token: zzz999\n");
  write(dir, "config/app.ts", "y\n");
  g(dir, "commit", "-qam", "rotate");

  const seal = await run(
    createSeal({
      mode: "default",
      owner: lead,
      repo: dir,
      target: { commit: "HEAD", kind: "commit" },
    })
  );

  await assert.rejects(
    run(history(seal, { kind: "show", path: "config", rev: "HEAD" })),
    /not a file/u
  );
  await assert.rejects(
    run(history(seal, { kind: "show", path: "config/*", rev: "HEAD" })),
    /not a file/u
  );
  const stat = await run(history(seal, { kind: "show", rev: "HEAD" }));
  assert.ok(!stat.includes("zzz999") && !stat.includes("abc123"));
  assert.ok(
    !/secrets\.yaml/u.test(stat),
    "withheld names are dropped from the file list"
  );
  assert.match(
    await run(
      history(seal, { kind: "show", path: "config/app.ts", rev: "HEAD" })
    ),
    /\+y/u
  );
});

test("mode-only change after the seal: refresh captures it as a metadata region", async () => {
  const dir = repo({ "run.sh": "echo hi\n" });
  write(dir, "run.sh", "echo hello\n");
  const seal = regions(await local(dir), () => ({ ownerRead: true }));
  makeExecutable(dir, "run.sh");

  const r = await run(refreshSeal(seal, emptyLedger));

  assert.deepEqual(r.files, ["run.sh"]);
  assert.ok(r.newRegions.length >= 1, "the changed region is unread");
  assert.match(
    readFileSync(await run(diffFile(r.seal)), "utf-8"),
    /new mode 100755/u
  );
  const fingerprintResult10 = await run(currentFingerprint(r.seal));
  assert.equal(fingerprintResult10.fingerprint, r.seal.fingerprint);
});

test("typechange refresh: an exec-bit change unreads only the section whose header changed", async () => {
  const dir = repo({ "plain.ts": "p\n" });
  stageLink(dir, "link", "plain.ts");
  g(dir, "commit", "-qm", "link");
  unlinkSync(join(dir, "link"));
  write(dir, "link", "echo hi\n");

  if (windows) {
    g(dir, "rm", "--cached", "--", "link");
    g(dir, "add", "--", "link");
  }

  const seal = regions(await local(dir), () => ({ ownerRead: true }));
  assert.equal(seal.regions.filter((x) => x.file === "link").length, 2);
  makeExecutable(dir, "link");

  const r = await run(refreshSeal(seal, emptyLedger));

  assert.equal(
    r.newRegions.length,
    1,
    "the symlink deletion keeps its receipt"
  );
  const shown = await run(renderRegions(r.seal, r.newRegions, leadOf(r.seal)));
  assert.match(shown.text, /new file mode 100755/u);
  assert.match(shown.text, /\+echo hi/u);
});

test("refresh uses the captured generation to reopen dependent findings", async () => {
  const dir = repo({
    "src/caller.ts": "export const call = () => div(1, 0)\n",
    "src/guard.ts": "export const checked = false\n",
    "src/math.ts": MATH,
  });

  write(dir, "src/math.ts", `${MATH}// first edit\n`);
  const seal = await local(dir);
  write(dir, "src/math.ts", `${MATH}// second edit\n`);

  const ledger = Ledger.make({
    entries: [
      entry("F1", {
        anchor: at("src/caller.ts", 1),
        evidence: ["src/guard.ts:1"],
        quote: "export const call = () => div(1, 0)",
        status: "confirmed",
      }),
    ],
    notes: [],
  });

  let attempt = 0;

  const result = await run(
    refreshSeal(seal, ledger, () =>
      Effect.sync(() => {
        attempt += 1;

        if (attempt === 1) {
          write(dir, "src/guard.ts", "export const checked = true\n");
        }
      })
    )
  );

  assert.equal(attempt, 2);
  assert.deepEqual(result.reopened, ["F1"]);
  assert.match(
    (await run(sealedFile(result.seal, "src/guard.ts"))) ?? "",
    /checked = true/u
  );
});

test("worktree refresh rebuilds the full diff: removed lines anchor on the base; unchanged regions keep receipts", async () => {
  const dir = repo({
    "a.ts": "const one = 1\nconst removed = 2\nconst three = 3\n",
    "b.ts": "bee\n",
  });

  write(
    dir,
    "a.ts",
    "const one = 1\nconst removed = 2\nconst three = 3\nconst four = 4\n"
  );
  write(dir, "b.ts", "bee2\n");
  const seal = regions(await local(dir), () => ({ ownerRead: true }));
  write(dir, "a.ts", "const one = 1\nconst three = 3\nconst four = 4\n");

  const r = await run(refreshSeal(seal, emptyLedger));

  assert.deepEqual(
    r.newRegions.map((x) => x.file),
    ["a.ts"],
    "b.ts kept its read receipt"
  );
  assert.ok(present(r.seal.regions.find((x) => x.file === "b.ts")).ownerRead);
  assert.ok(
    await run(checkQuote(r.seal, at("a.ts", 2, "old"), "const removed = 2")),
    "a line removed after the seal anchors on the base side"
  );
  await assert.rejects(
    run(checkQuote(r.seal, at("a.ts", 2), "const removed = 2")),
    /not found/u
  );
  assert.doesNotMatch(
    readFileSync(await run(diffFile(r.seal)), "utf-8"),
    /# directorate: refresh/u,
    "one coherent base→post-image diff"
  );
});

test("refresh: changing the first hunk keeps receipts for unchanged later hunks in the same file", async () => {
  const base = Array.from(
    { length: 30 },
    (_, i) => `const l${i + 1} = ${i + 1}`
  );

  // Lines 2 and 25 change: two hunks far enough apart not to merge.
  const edited = (early: string) =>
    `${base.with(1, early).with(24, "const late = 25").join("\n")}\n`;

  const dir = repo({ "a.ts": `${base.join("\n")}\n` });

  write(dir, "a.ts", edited("const early = 2"));
  const seal = regions(await local(dir), () => ({ ownerRead: true }));
  assert.equal(seal.regions.length, 2, "two separated hunks");
  write(dir, "a.ts", edited("const earlier = 2"));

  const r = await run(refreshSeal(seal, emptyLedger));

  assert.deepEqual(
    r.newRegions.map((x) => x.newStart),
    [present(seal.regions[0]).newStart],
    "only the changed first hunk is unread"
  );
  assert.ok(
    present(r.seal.regions[1]).ownerRead,
    "the later hunk keeps its receipt"
  );
});

test("lead cannot launder severity through duplicates; refuting a target reopens its duplicates", () => {
  const F1 = entry("F1", {
    status: "confirmed",
    verdicts: [
      Verdict.make({
        at: T0,
        by: lead,
        evidence: ["a:1"],
        rationale: "",
        severity: "minor",
        verdict: "confirmed",
      }),
    ],
  });

  const F2 = entry("F2", { raisedBy: lead, severity: "blocking" });
  const ledger: Ledger = Ledger.make({ entries: [F1, F2], notes: [] });
  assert.match(
    verdictError(
      F2,
      lead,
      { evidence: ["a:1"], of: EntryIdSchema.make("F1"), verdict: "duplicate" },
      ledger
    ) ?? "",
    /hide the higher claim/u
  );
  const F3 = entry("F3", { severity: "important" });

  const F4 = entry("F4", {
    status: "duplicate",
    verdicts: [
      Verdict.make({
        at: T0,
        by: refuter,
        evidence: ["a:1"],
        of: EntryIdSchema.make("F3"),
        rationale: "",
        verdict: "duplicate",
      }),
    ],
  });

  const r = decide(
    Ledger.make({ entries: [F3, F4], notes: [] }),
    Entry.make({ ...F3, status: "refuted" })
  );

  assert.deepEqual(r.reopened, ["F4"]);
  assert.deepEqual(
    r.ledger.entries.map((e) => e.status),
    ["refuted", "open"]
  );
  assert.deepEqual(
    decide(
      Ledger.make({ entries: [F3, F4], notes: [] }),
      Entry.make({ ...F3, status: "confirmed" })
    ).reopened,
    [],
    "only a refutation reopens them"
  );
});

const duplicateOf = (of: string) =>
  Verdict.make({
    at: T0,
    by: refuter,
    evidence: ["a:1"],
    of: EntryIdSchema.make(of),
    rationale: "",
    verdict: "duplicate",
  });

test("refuting the end of a duplicate chain reopens every duplicate merged into it", () => {
  const F1 = entry("F1");

  const F2 = entry("F2", {
    status: "duplicate",
    verdicts: [duplicateOf("F1")],
  });

  const F3 = entry("F3", {
    status: "duplicate",
    verdicts: [duplicateOf("F2")],
  });

  const r = decide(
    Ledger.make({ entries: [F1, F2, F3], notes: [] }),
    Entry.make({ ...F1, status: "refuted" })
  );

  assert.deepEqual(r.reopened, ["F2", "F3"]);
  assert.deepEqual(
    r.ledger.entries.map((e) => e.status),
    ["refuted", "open", "open"]
  );
  assert.deepEqual(
    r.ledger.entries.slice(1).map((e) => e.history?.map((v) => v.of)),
    [["F1"], ["F2"]],
    "each keeps its duplicate verdict in its history"
  );
});

test("quote snapping prefers the nearest match, not the first one above", async () => {
  const dir = repo();
  write(dir, "y.ts", "  return cached\nconst a = 1\n  return cached\n");
  const s2 = await local(dir);

  const lineResult2 = await run(
    checkQuote(s2, at("y.ts", 3), "  return cached")
  );

  assert.equal(lineResult2.line, 3);

  const lineResult3 = await run(
    checkQuote(s2, at("y.ts", 2), "  return cached")
  );

  assert.equal(
    lineResult3.line,
    3,
    "ties go to the line below (distance order 0, +1, -1)"
  );
});

test("interrupting a mutation releases its lock", async () => {
  const seal = await local(repo());
  await run(
    Effect.gen(function* interruptLock() {
      const locked = yield* Deferred.make<boolean>();
      const st = yield* Records;

      const first = yield* st
        .withLock(
          seal.id,
          Deferred.succeed(locked, true).pipe(Effect.andThen(Effect.never))
        )
        .pipe(Effect.forkChild);

      yield* Deferred.await(locked);
      yield* Fiber.interrupt(first);
      yield* st.withLock(seal.id, Effect.void).pipe(Effect.timeout("1 second"));
    })
  );
});

test("an orphaned mutation lock is taken over", async () => {
  const seal = await local(repo());
  const lock = join(state, seal.id, "mutation.lock");

  const takeOver = store.pipe(
    Effect.flatMap((st) =>
      st.withLock(seal.id, Effect.void).pipe(Effect.timeout("1 second"))
    )
  );

  // A lock without a holder record, left long ago.
  mkdirSync(lock);
  const old = new Date(Date.now() - 60 * 60_000);
  fs.utimesSync(lock, old, old);
  await run(takeOver);
  assert.equal(fs.existsSync(lock), false);

  // A fresh lock whose holder process is gone.
  mkdirSync(lock);
  writeFileSync(
    join(lock, "holder"),
    JSON.stringify({ at: Date.now(), pid: 2 ** 22 + 1, token: "x" })
  );
  await run(takeOver);
  assert.equal(fs.existsSync(lock), false);
});

test("concurrent takeovers of an orphaned mutation lock admit one writer at a time", async () => {
  const seal = await local(repo());
  const lock = join(state, seal.id, "mutation.lock");

  mkdirSync(lock);
  writeFileSync(
    join(lock, "holder"),
    JSON.stringify({ at: Date.now(), pid: 2 ** 22 + 1, token: "x" })
  );

  let active = 0;
  let most = 0;
  let asides = 0;

  const writer = Effect.gen(function* writer() {
    active += 1;
    most = Math.max(most, active);
    yield* Effect.sleep("200 millis");
    active -= 1;
  });

  // Late reclaimers: each later move of the lock aside, and any move back, lands after other writers have retried.
  const delay = (from: string, to: string) => {
    if (to.includes(".stale-")) {
      asides += 1;

      return (asides - 1) * 40;
    }

    return from.includes(".stale-") ? 100 : 0;
  };

  const slowRenames = Effect.gen(function* slowRenames() {
    const real = yield* FileSystem.FileSystem;

    return FileSystem.FileSystem.of({
      ...real,
      rename: (from, to) =>
        Effect.sleep(delay(from, to)).pipe(
          Effect.andThen(real.rename(from, to))
        ),
    });
  });

  await run(
    Effect.gen(function* takeOvers() {
      const st = yield* Records.pipe(
        Effect.provide(Layer.fresh(Records.layer)),
        Effect.provideService(FileSystem.FileSystem, yield* slowRenames)
      );

      yield* Effect.forEach(
        Array.from({ length: 4 }),
        () => st.withLock(seal.id, writer),
        { concurrency: "unbounded", discard: true }
      );
    }).pipe(Effect.timeout("10 seconds"))
  );

  assert.equal(most, 1);
  assert.deepEqual(
    fs
      .readdirSync(join(state, seal.id))
      .filter((name) => name.includes("mutation.lock")),
    []
  );
});

test("mutation lock excludes a separate process", async () => {
  const seal = await local(repo());
  const exec = promisify(execFile);

  const probe = (method: "withLock" | "withShipLock", id: string, ms: number) =>
    exec(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
    import { Effect } from "effect"
    import { platformLayer } from "./src/index.ts"
    import { Records } from "./src/records/records.ts"
    console.log(await Effect.runPromise(Effect.flatMap(Effect.service(Records), (store) => store.${method}(process.argv[1], Effect.succeed("acquired"))).pipe(
      Effect.timeoutOrElse({ duration: ${ms}, orElse: () => Effect.succeed("waiting") }),
      Effect.provide(platformLayer),
    )))
  `,
        id,
      ],
      {
        cwd: new URL("../", import.meta.url),
        env: { ...process.env, DIRECTORATE_STATE_DIR: state },
        timeout: 5000,
      }
    );

  const excludes = async (method: "withLock" | "withShipLock", id: string) => {
    const result = await run(
      Effect.gen(function* lockedProbe() {
        const st = yield* store;

        const held = Effect.tryPromise(() => probe(method, id, 150));

        return yield* method === "withLock"
          ? st.withLock(SealIdSchema.make(id), held)
          : st.withShipLock(id, held);
      })
    );

    assert.equal(result.stdout.trim(), "waiting", method);
    const released = await probe(method, id, 2000);
    assert.equal(released.stdout.trim(), "acquired", method);
  };

  await excludes("withLock", seal.id);
  await excludes("withShipLock", "ses-shared");
});

test("PR freshness with a fake gh: unfetched base move is unverified; unfetched head move is stale", async () => {
  const dir = repo();
  g(dir, "checkout", "-q", "-b", "feat");
  write(dir, "src/math.ts", `${MATH}// pr\n`);
  g(dir, "commit", "-qam", "pr");
  const head = g(dir, "rev-parse", "HEAD").trim();
  const base = g(dir, "rev-parse", "main").trim();
  const json = join(dir, ".git", "pr.json");

  const runPr = withGh(
    `process.stdout.write(require("node:fs").readFileSync(${JSON.stringify(json)}));`
  );

  const meta = (h: string, b: string) =>
    writeFileSync(
      json,
      JSON.stringify({
        baseRefName: "main",
        baseRefOid: b,
        headRefName: "feat",
        headRefOid: h,
        number: 7,
        title: "t",
        url: "u",
      })
    );

  writeFileSync(json, "{}");
  await assert.rejects(
    runPr(
      createSeal({
        mode: "default",
        owner: lead,
        repo: dir,
        target: { kind: "pr", pr: "7" },
      })
    ),
    /Invalid GitHub CLI response/u
  );
  meta(head, base);

  const seal = await runPr(
    createSeal({
      mode: "default",
      owner: lead,
      repo: dir,
      target: { kind: "pr", pr: "7" },
    })
  );

  const fingerprintResult11 = await runPr(currentFingerprint(seal));
  assert.equal(fingerprintResult11.fingerprint, seal.fingerprint);
  meta(head, "1".repeat(40));
  await assert.rejects(
    runPr(currentFingerprint(seal)),
    /base moved .* not fetched/u
  );
  meta("2".repeat(40), base);
  const cur = await runPr(currentFingerprint(seal));
  assert.match(cur.unfetched ?? "", /PR head moved/u);

  const { md } = await runPr(
    finalize(
      await runPr(loadSeal(seal.id)),
      emptyLedger,
      {},
      Result.succeed(cur)
    )
  );

  assert.match(md, /status: \*\*stale\*\*/u);
});

test("budget lines are written for each role", async () => {
  const now = Date.parse("2026-01-01T00:00:00Z");

  const s = Window.make({
    budgetMinutes: 10,
    createdAt: DateTime.makeUnsafe(now - 9 * 60_000),
    deadline: DateTime.makeUnsafe(now + 60_000),
  });

  await runPromise(
    Effect.gen(function* testBudgetLines() {
      yield* TestClock.setTime(now);
      assert.match(
        yield* budgetLine(agentOf("directorate_auditor"), s),
        /file surviving candidates now and hand off/u
      );
      assert.match(
        yield* budgetLine(agentOf("directorate_compliance"), s),
        /finish the entry in hand/u
      );
      assert.match(
        yield* budgetLine(agentOf("directorate_liaison"), s),
        /call directorate_report/u
      );
      assert.doesNotMatch(
        yield* budgetLine(agentOf("directorate_auditor"), s),
        /directorate_report/u
      );
    }).pipe(Effect.provide(TestClock.layer()))
  );
});

// ---------- re-checks ----------
const confirmedBy = (by: Actor, evidence: string[]) =>
  Verdict.make({
    at: T0,
    by,
    evidence,
    rationale: "",
    severity: "important",
    verdict: "confirmed",
  });

test("re-check: identical chunks carry only their own read receipts", async () => {
  const dir = repo();
  write(dir, "repeated.txt", "repeat\n".repeat(1199));
  const sealed = await local(dir);
  assert.equal(sealed.regions.length, 3);

  const prior = Seal.make({
    ...regions(sealed, (_, i) =>
      i < 2 ? { ownerRead: true, readBy: ["owner"] } : {}
    ),
    reportedAt: T0,
  });

  const next = await run(
    recheckSeal({
      ledger: emptyLedger,
      owner: lead,
      prior,
    })
  );

  assert.deepEqual(
    coverageSummary(next.seal).unread.map((r) => r.id),
    ["R3"]
  );
});

test("re-check: keeps the base and unchanged reads, carries verified findings and leads, reopens what the fixes touched", async () => {
  const dir = repo({
    "src/math.ts": MATH,
    "src/other.ts": "export const other = 1\n",
  });

  write(dir, "src/math.ts", `${MATH}export const z = 1\n`);
  write(dir, "src/other.ts", "export const other = 2\n");
  const sealed = await local(dir);

  const ledger: Ledger = Ledger.make({
    entries: [
      entry("F1", {
        severity: "important",
        status: "confirmed",
        verdicts: [confirmedBy(refuter, ["src/math.ts:2"])],
      }),
      entry("F2", {
        anchor: at("src/other.ts", 1),
        evidence: ["src/other.ts:1"],
        quote: "export const other = 2",
        severity: "important",
        status: "confirmed",
        verdicts: [confirmedBy(refuter, ["src/other.ts:1"])],
      }),
      entry("F3", { status: "refuted" }),
      entry("F4"),
      entry("F5", {
        status: "duplicate",
        verdicts: [
          Verdict.make({
            at: T0,
            by: refuter,
            evidence: ["src/math.ts:2"],
            of: EntryIdSchema.make("F1"),
            rationale: "",
            verdict: "duplicate",
          }),
        ],
      }),
    ],
    notes: [
      Note.make({
        at: T0,
        by: lead,
        kind: "unanswered",
        text: "is div ever called with 0?",
      }),
    ],
  });

  const prior = Seal.make({
    ...regions(sealed, () => ({ ownerRead: true, readBy: ["owner"] })),
    reportedAt: T0,
  });

  await run(store.pipe(Effect.flatMap((st) => st.saveBoth(prior, ledger))));

  await assert.rejects(
    run(recheckSeal({ ledger, owner: lead, prior: sealed })),
    /has not been reported/u
  );

  // The fix touches math.ts only, and everything is committed: the base stays where the earlier review had it.
  write(dir, "src/math.ts", `${MATH}export const z = 2\n`);
  g(dir, "add", "-A");
  g(dir, "commit", "-qm", "fix");
  const r = await run(recheckSeal({ ledger, owner: lead, prior }));

  assert.equal(r.seal.recheckOf, sealed.id);
  assert.notEqual(r.seal.id, sealed.id);
  assert.equal(
    r.seal.baseSha,
    sealed.baseSha,
    "committing the fixes is not a new change"
  );
  assert.match(
    await run(history(r.seal, { kind: "log" })),
    /\bfix\b/u,
    "a worktree re-check records the current HEAD"
  );
  assert.equal(r.seal.panel, undefined);
  assert.deepEqual(r.files, ["src/math.ts"]);
  const byFile = (f: string) => r.seal.regions.filter((x) => x.file === f);
  assert.ok(
    byFile("src/other.ts").every((x) => x.ownerRead),
    "unchanged regions keep their reads"
  );
  assert.ok(
    byFile("src/math.ts").every((x) => !x.ownerRead),
    "changed regions are read again"
  );

  // F3 (refuted) and F5 (a duplicate of a confirmed finding) do not carry; the rest are renumbered.
  assert.deepEqual(
    r.ledger.entries.map((e) => [
      e.id,
      e.carried?.id,
      e.carried?.status,
      e.status,
    ]),
    [
      ["F1", "F1", "confirmed", "open"],
      ["F2", "F2", "confirmed", "confirmed"],
      ["F3", "F4", "unverified", "open"],
    ]
  );
  assert.deepEqual(r.reopened, ["F1", "F3"]);
  assert.deepEqual(r.kept, ["F2"]);
  assert.match(
    r.ledger.entries[0]?.staleReason ?? "",
    /changed since .*src\/math\.ts/u
  );
  assert.equal(
    present(r.ledger.entries[0]).verdicts.length,
    0,
    "a reopened finding's verdicts move to its history"
  );
  assert.deepEqual(r.unanswered, ["is div ever called with 0?"]);
  assert.deepEqual(r.ledger.notes, []);

  const recheckOfResult = await run(loadSeal(r.seal.id));
  assert.equal(recheckOfResult.recheckOf, sealed.id);
  const entriesResult = await run(loadLedger(r.seal.id));
  assert.equal(entriesResult.entries.length, 3);
  const reportedAtResult = await run(loadSeal(sealed.id));
  assert.ok(reportedAtResult.reportedAt, "the earlier seal stays reported");
});

test("re-check: reopens a confirmed finding whose verdict cites an installed dependency", async () => {
  const dir = repo({ ".gitignore": "node_modules/\n", "src/math.ts": MATH });
  write(dir, "src/math.ts", `${MATH}export const z = 1\n`);
  write(dir, "node_modules/lib/index.js", "module.exports = 1\n");
  const sealed = await local(dir);

  const ledger: Ledger = Ledger.make({
    entries: [
      entry("F1", {
        severity: "important",
        status: "confirmed",
        verdicts: [confirmedBy(refuter, ["node_modules/lib/index.js:1"])],
      }),
      entry("F2", {
        severity: "important",
        status: "confirmed",
        verdicts: [confirmedBy(refuter, ["src/math.ts:2"])],
      }),
    ],
    notes: [],
  });

  const prior = Seal.make({ ...sealed, reportedAt: T0 });
  await run(store.pipe(Effect.flatMap((st) => st.saveBoth(prior, ledger))));

  // Only the installed dependency changes: Git sees nothing.
  write(dir, "node_modules/lib/index.js", "module.exports = 2\n");
  const r = await run(recheckSeal({ ledger, owner: lead, prior }));

  assert.deepEqual(r.files, []);
  assert.deepEqual(r.reopened, ["F1"]);
  assert.deepEqual(r.kept, ["F2"]);
  assert.match(
    r.ledger.entries[0]?.staleReason ?? "",
    /installed dependencies .*node_modules\/lib\/index\.js/u
  );
});

test("re-check verdicts: only carried entries resolve, only Compliance decides carried verified findings, nobody resolves their own", () => {
  const verified = entry("F1", {
    carried: Carried.make({
      id: EntryIdSchema.make("F7"),
      status: "confirmed",
    }),
  });

  const unverified = entry("F2", {
    carried: Carried.make({
      id: EntryIdSchema.make("F8"),
      status: "unverified",
    }),
  });

  const own = entry("F3", {
    carried: Carried.make({
      id: EntryIdSchema.make("F9"),
      status: "unverified",
    }),
    raisedBy: lead,
  });

  const fresh = entry("F4");

  const ledger: Ledger = Ledger.make({
    entries: [verified, unverified, own, fresh],
    notes: [],
  });

  const v = (
    e: Entry,
    by: Actor,
    verdict: Verdict["verdict"],
    evidence = ["a:1"]
  ) => verdictError(e, by, { evidence, verdict }, ledger);

  assert.match(v(fresh, refuter, "resolved") ?? "", /new in this review/u);
  assert.match(
    v(verified, lead, "resolved") ?? "",
    /route it to directorate_compliance/u
  );
  assert.match(
    v(verified, lead, "refuted") ?? "",
    /route it to directorate_compliance/u,
    "the lead cannot drop a verified finding"
  );
  assert.equal(v(verified, refuter, "resolved"), undefined);
  assert.equal(v(verified, refuter, "confirmed"), undefined);
  assert.match(
    v(verified, refuter, "resolved", []) ?? "",
    /lines that fix it/u
  );
  assert.equal(
    v(unverified, lead, "resolved"),
    undefined,
    "minor unverified leads by others follow the usual rules"
  );
  assert.match(
    v(own, lead, "resolved") ?? "",
    /different session must resolve/u
  );
  assert.equal(
    v(own, lead, "refuted"),
    undefined,
    "an unverified lead of one's own may still be withdrawn"
  );
});

test("resolving an entry reopens its duplicates", () => {
  const F1 = entry("F1", {
    carried: Carried.make({
      id: EntryIdSchema.make("F1"),
      status: "confirmed",
    }),
  });

  const F2 = entry("F2", {
    status: "duplicate",
    verdicts: [
      Verdict.make({
        at: T0,
        by: refuter,
        evidence: ["a:1"],
        of: EntryIdSchema.make("F1"),
        rationale: "",
        verdict: "duplicate",
      }),
    ],
  });

  const { ledger, reopened } = decide(
    Ledger.make({ entries: [F1, F2], notes: [] }),
    Entry.make({ ...F1, status: "resolved" })
  );

  assert.deepEqual(reopened, ["F2"]);
  assert.match(present(ledger.entries[1]).staleReason ?? "", /was resolved/u);
});

test("re-check Directive: names the earlier seal, marks findings still present or new, and lists what was resolved", () => {
  const earlier = SealIdSchema.make("directorate-20260101000000-aaaaaa");

  const seal = bareSeal({
    createdAt: T0,
    deadline: T0,
    id: SealIdSchema.make("directorate-20260101000000-bbbbbb"),
    recheckOf: earlier,
  });

  const still = entry("F1", {
    carried: Carried.make({
      id: EntryIdSchema.make("F3"),
      status: "confirmed",
    }),
    severity: "important",
    status: "confirmed",
    title: "still broken",
    verdicts: [confirmedBy(refuter, ["src/math.ts:2"])],
  });

  const fresh = entry("F2", {
    status: "confirmed",
    title: "introduced by the fix",
    verdicts: [
      Verdict.make({
        ...confirmedBy(refuter, ["src/math.ts:2"]),
        severity: "minor",
      }),
    ],
  });

  const fixed = entry("F3", {
    carried: Carried.make({
      id: EntryIdSchema.make("F5"),
      status: "confirmed",
    }),
    status: "resolved",
    title: "was broken",
    verdicts: [
      Verdict.make({
        at: T0,
        by: refuter,
        evidence: ["src/math.ts:1"],
        rationale: "guarded now",
        verdict: "resolved",
      }),
    ],
  });

  const render = (
    entries: Entry[],
    status: Parameters<typeof renderReport>[0]["status"] = "complete"
  ) =>
    renderReport({
      ledger: Ledger.make({ entries, notes: [] }),
      reasons: [],
      seal,
      status,
    });

  const md = render([still, fresh, fixed]);
  assert.match(md, new RegExp(`re-check of \`${earlier}\``, "u"));
  assert.match(md, /2 verified, 1 resolved, 0 refuted/u);
  assert.match(
    md,
    new RegExp(
      `still broken\\*\\* .* · still present \\(F3 in \`${earlier}\`\\)`,
      "u"
    )
  );
  assert.match(md, /introduced by the fix\*\* .* · new$/mu);
  assert.match(
    md,
    new RegExp(
      `### Resolved Since \`${earlier}\`\\n- was broken — was \`src/math\\.ts:2\` \\(minor, F5\\); resolved by directorate_compliance: guarded now \`src/math\\.ts:1\``,
      "u"
    )
  );
  assert.match(
    render([fixed]),
    /<Approved\/Tolerated> — Prior Findings Resolved/u
  );
  assert.match(
    render([Entry.make({ ...still, status: "open", verdicts: [] })], "partial"),
    new RegExp(`verified as F3 in \`${earlier}\`, not re-checked`, "u")
  );
});

test("render: a failed Auditor on a missing Seat's model is still reported", async () => {
  const dir = repo();
  write(dir, "src/math.ts", `${MATH}// x\n`);
  const sealed = await local(dir);

  const seal = Seal.make({
    ...sealed,
    children: [
      new Dispatch({
        agent: "directorate_auditor",
        call: CallIdSchema.make("a1"),
        model: "other/gamma",
        prompt: "seal: x\nquestion: is div ever called with 0?",
        startedAt: T0,
        status: "failed",
      }),
    ],
    panel: ["other/gamma"],
  });

  const md = renderReport({
    ledger: emptyLedger,
    seal,
    ...assess(seal, emptyLedger, {}, "normal"),
  });

  assert.match(
    md,
    /- directorate_auditor did not complete: is div ever called with 0\?/u
  );
  assert.match(md, /- Directorate Seat gamma: never launched/u);
});

test("follow-up prefilter: a generated follow-up prompt passes, ordinary input does not", () => {
  assert.ok(
    mayBeFollowUp(
      followUpPrompt({ call: CallIdSchema.make("c1"), prompt: "check F2" })
    )
  );
  assert.ok(!mayBeFollowUp("check F2"));
  assert.ok(!mayBeFollowUp("[Directorate follow-up: c1]"));
});

test("a staged-only change to an assume-unchanged file whose working copy is back at the base is not in the sealed diff", async () => {
  const dir = repo({ "src/a.ts": "committed\n", "src/b.ts": "same\n" });
  write(dir, "src/a.ts", "staged\n");
  g(dir, "add", "src/a.ts");
  write(dir, "src/a.ts", "committed\n");
  g(dir, "update-index", "--assume-unchanged", "src/a.ts");
  assert.match(g(dir, "diff", "HEAD"), /^\+staged$/mu, "git diffs the index");
  const seal = await local(dir);
  const patch = readFileSync(await run(diffFile(seal)), "utf-8");

  assert.doesNotMatch(patch, /staged/u);
  assert.ok(seal.files.every((f) => f.path !== "src/a.ts"));
  assert.ok(seal.regions.every((r) => r.file !== "src/a.ts"));
  const read = await run(readable(seal, "src/a.ts"));
  assert.equal(read.content, "committed\n");
  const current = await run(currentFingerprint(seal));
  assert.equal(current.fingerprint, seal.fingerprint);
});

test("worktree signatures keep their stored form: deleted, withheld, and mode with the sha256 of the bytes", async () => {
  const dir = repo({ "src/a.ts": "original\n", "src/b.ts": "same\n" });
  write(dir, ".gitignore", "src/a.ts\n");
  g(dir, "add", ".gitignore");
  g(dir, "commit", "-qm", "ignore");
  g(dir, "rm", "--cached", "-q", "src/a.ts");
  write(dir, "src/b.ts", "edited\n");
  write(dir, ".env", "TOKEN=1\n");
  const seal = await local(dir);
  const edited = createHash("sha256").update("edited\n").digest("hex");

  assert.deepEqual(seal.sigs, {
    ".env": "withheld",
    "src/a.ts": "deleted",
    "src/b.ts": `file:${edited}`,
  });
});

/** The seal a fresh Sessions, as after a plugin reload, finds recorded on a session. */
const recordedBy = (sessionID: SessionId) =>
  Sessions.use((s) => s.recordedSeal(sessionID)).pipe(
    Effect.provide(Layer.fresh(Sessions.layer))
  );

test("closing a reported seal keeps the record of a review its Liaison started while a child was being stopped", async () => {
  // Host session ids, which the instruction entries validate.
  const LEAD = SessionIdSchema.make("ses_lead");
  const recorded = new Map<string, Map<string, string>>();
  const stopping = Deferred.makeUnsafe<true>();
  const release = Deferred.makeUnsafe<true>();

  // SAFETY: Sessions' record and close touch only instruction entries and interrupts.
  const host = Object.assign(Object.create(null) as Plugin.Context, {
    session: {
      instructions: {
        entry: {
          list: ({ sessionID }: { sessionID: string }) =>
            Effect.sync(() =>
              [...(recorded.get(sessionID) ?? [])].map(([key, value]) => ({
                key,
                value,
              }))
            ),
          put: (e: { key: string; sessionID: string; value: string }) =>
            Effect.sync(() => {
              const map = recorded.get(e.sessionID) ?? new Map();
              recorded.set(e.sessionID, map.set(e.key, e.value));
            }),
          remove: (e: { key: string; sessionID: string }) =>
            Effect.sync(() => {
              recorded.get(e.sessionID)?.delete(e.key);
            }),
        },
      },
      interrupt: () =>
        Deferred.succeed(stopping, true).pipe(
          Effect.andThen(Deferred.await(release))
        ),
    },
  });

  const reported = bareSeal({
    children: [
      new Dispatch({
        agent: "directorate_auditor",
        call: CallIdSchema.make("a1"),
        prompt: "question: q",
        session: SessionIdSchema.make("ses_kid"),
        startedAt: T0,
        status: "running",
      }),
    ],
    id: SealIdSchema.make("directorate-20260101000000-aaaaaa"),
    ownerSession: LEAD,
    reportedAt: T0,
  });

  const next = bareSeal({
    id: SealIdSchema.make("directorate-20260101000100-bbbbbb"),
    ownerSession: LEAD,
  });

  const [kept, cleared] = await run(
    Effect.gen(function* closeRace() {
      const sessions = yield* Sessions;
      yield* sessions.record(LEAD, reported);
      const closing = yield* Effect.forkChild(sessions.close(reported));
      yield* Deferred.await(stopping);
      yield* sessions.record(LEAD, next);
      yield* Deferred.succeed(release, true);
      yield* Fiber.join(closing);
      const afterRace = yield* recordedBy(LEAD);

      // Without a newer review, closing clears the record it names.
      yield* sessions.record(LEAD, reported);
      yield* sessions.close(reported);

      return [afterRace, yield* recordedBy(LEAD)] as const;
    }).pipe(
      Effect.provide(Layer.fresh(Sessions.layer)),
      Effect.provideService(Host, host)
    )
  );

  assert.equal(kept, next.id, "a reloaded plugin still finds the new review");
  assert.equal(cleared, undefined);
});
