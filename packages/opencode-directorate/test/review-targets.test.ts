// Review targets: auto, range, PR, and commit seals, shallow clones, submodules, SHA-256 repositories, the store.
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import type { Plugin } from "@opencode/plugin/effect";
import {
  DateTime,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Result,
} from "effect";
import { TestClock } from "effect/testing";

import { Actor } from "../src/feature/agents/agent.ts";
import { EntryIdSchema } from "../src/feature/ledger/entry.ts";
import { finalize } from "../src/feature/report/filing.ts";
import { Host, Worktree } from "../src/platform/platform.ts";
import { Records } from "../src/records/records.ts";
import { readable, sealedFile } from "../src/seal/content.ts";
import {
  BackgroundWrite,
  Lockdown,
  ShipLink,
  Takeover,
  ToolCall,
} from "../src/seal/door.ts";
import { currentFingerprint, FreshnessUnchecked } from "../src/seal/ends.ts";
import { Seal } from "../src/seal/record.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { changesSinceSeal } from "../src/seal/seal.ts";
import {
  ReviewDoor,
  sessionsBase,
  withBudgetFooter,
} from "../src/seal/sessions.ts";
import { history, renderRegions } from "../src/seal/views.ts";
import { reviewLayer } from "../src/workflow/review/bureau.ts";
import { shipStamp } from "../src/workflow/review/review.ts";
import { ShipIdSchema } from "../src/workflow/review/ship-link.ts";
import { bareSeal, createSeal, emptyLedger } from "./fixtures.ts";
import { initFixtureRepo } from "./git-fixture.ts";
import { runPromise } from "./logs.ts";
import {
  MATH,
  diffFile,
  directoryLink,
  dirs,
  g,
  join,
  lead,
  leadOf,
  loadLedger,
  loadSeal,
  local,
  makeExecutable,
  mkdirSync,
  mkdtempSync,
  present,
  readFileSync,
  repo,
  rmSync,
  run,
  state,
  symlinkSync,
  testPlatform,
  unlinkSync,
  windows,
  withGh,
  write,
  writeFileSync,
} from "./review-support.ts";

test("freshness stays pending before 20 seconds and reports its exact timeout at the deadline", async () => {
  await run(
    Effect.gen(function* freshnessDeadline() {
      const wt = yield* Worktree;
      const entered = yield* Deferred.make<true>();
      const seal = bareSeal({ postImage: "worktree" });

      const checking = yield* currentFingerprint(seal).pipe(
        Effect.provideService(Worktree, {
          ...wt,
          fingerprint: () =>
            Deferred.succeed(entered, true).pipe(Effect.andThen(Effect.never)),
        }),
        Effect.result,
        Effect.forkChild
      );

      yield* Deferred.await(entered);
      yield* TestClock.adjust("19999 millis");
      assert.equal(checking.pollUnsafe(), undefined);

      yield* TestClock.adjust("1 millis");
      assert.deepEqual(
        yield* Fiber.join(checking),
        Result.fail(
          new FreshnessUnchecked({
            message: "freshness check timed out after 20s",
          })
        )
      );
    }).pipe(Effect.provide(TestClock.layer()))
  );
});

test("the reported door skips quiet bodies, runs takeover without saves, and commits a ship writer's empty revision", async () => {
  // SAFETY: hydrating this reported review only needs the location and its marker lookup during the epilogue.
  const host = Object.assign(Object.create(null) as Plugin.Context, {
    location: { directory: "/test" },
    session: {
      instructions: { entry: { list: () => Effect.succeed([]) } },
    },
  });

  await run(
    Effect.gen(function* reportedDoor() {
      const store = yield* Records;
      const door = yield* sessionsBase;

      const seal = bareSeal({
        reportedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
      });

      yield* store.create(seal.id, store.saveBoth(seal, emptyLedger));
      const seen: string[] = [];

      const quiet = yield* door.stage(seal.id, BackgroundWrite.make({}), () =>
        Effect.sync(() => {
          seen.push("quiet body");

          return { out: "quiet" };
        })
      );

      assert.deepEqual(yield* door.commit(seal.id, quiet), {
        seal,
        version: undefined,
      });

      const takeover = yield* door.stage(seal.id, Takeover.make({}), (review) =>
        Effect.gen(function* readWithoutSaving() {
          seen.push("takeover body");
          yield* review.checkpoint(
            Seal.make({ ...seal, description: "checkpoint" })
          );
          assert.deepEqual(yield* store.load(seal.id), seal);

          return {
            out: "takeover",
            seal: Seal.make({ ...seal, description: "final" }),
          };
        })
      );

      assert.deepEqual(yield* door.commit(seal.id, takeover), {
        seal,
        version: undefined,
      });
      assert.deepEqual(yield* store.load(seal.id), seal);

      const ship = yield* door.stage(seal.id, ShipLink.make({}), () =>
        Effect.sync(() => {
          seen.push("ship body");

          return { out: "ship" };
        })
      );

      const committed = yield* door.commit(seal.id, ship);
      assert.ok(committed.version);
      assert.deepEqual(committed.seal, seal);
      assert.deepEqual(seen, ["takeover body", "ship body"]);

      const stamp = yield* shipStamp;
      const first = ShipIdSchema.make("11111111-1111-4111-8111-111111111111");
      const second = ShipIdSchema.make("22222222-2222-4222-8222-222222222222");

      assert.equal(yield* stamp(seal.id, first), first);
      const firstSaved = yield* store.load(seal.id);
      assert.equal(
        firstSaved.ship,
        first,
        "first stamp must persist on a reported seal"
      );
      assert.deepEqual(firstSaved.reportedAt, seal.reportedAt);
      const firstVersion = yield* store.version(seal.id);

      assert.equal(
        yield* stamp(seal.id, second),
        first,
        "competing stamp must return the first Ship ID"
      );
      assert.deepEqual(
        yield* store.load(seal.id),
        firstSaved,
        "competing stamp must not change the stored seal"
      );
      assert.deepEqual(
        yield* store.version(seal.id),
        firstVersion,
        "competing stamp must not rewrite the stored seal"
      );
    }).pipe(
      Effect.provide(Layer.fresh(reviewLayer)),
      Effect.provideService(Host, host)
    )
  );
});

test("the budget footer uses the caller's role, defaults to the Liaison, and leaves reported text alone", () =>
  runPromise(
    Effect.gen(function* footer() {
      const at = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
      yield* TestClock.setTime(DateTime.toEpochMillis(at));

      const open = bareSeal({ createdAt: at, deadline: at });
      const reported = Seal.make({ ...open, reportedAt: at });

      const auditor = Actor.make({
        agent: "directorate_auditor",
        session: lead.session,
      });

      const unknown = Actor.make({ ...auditor, agent: "build" });

      assert.match(
        (yield* withBudgetFooter(open, "body", auditor)).content,
        /^body\n\n.*LOCKED: file final candidates or notes and stop$/su
      );
      const liaison = yield* withBudgetFooter(open, "body");

      assert.match(
        liaison.content,
        /^body\n\n.*LOCKED: <Containment\/Window> expired — call directorate_report now$/su
      );
      assert.deepEqual(yield* withBudgetFooter(open, "body", unknown), liaison);
      assert.deepEqual(yield* withBudgetFooter(reported, "body", auditor), {
        content: "body",
      });
    }).pipe(Effect.provide(TestClock.layer()))
  ));

test("a tool queued before lockdown is refused at admission after its deadline", async () => {
  // SAFETY: an unarmed review only reads the host's location while opening here.
  const host = Object.assign(Object.create(null) as Plugin.Context, {
    location: { directory: "/test" },
  });

  await runPromise(
    Effect.gen(function* admissionClock() {
      const door = yield* ReviewDoor;
      const store = yield* Records;
      const start = DateTime.makeUnsafe("2026-01-01T00:00:00Z");

      const seal = bareSeal({
        createdAt: start,
        deadline: DateTime.add(start, { milliseconds: 100 }),
        id: SealIdSchema.make("directorate-20260101000000-d10c01"),
        ownerSession: lead.session,
      });

      yield* TestClock.setTime(DateTime.toEpochMillis(start));
      yield* store.create(seal.id, store.saveBoth(seal, emptyLedger));

      const tool = "directorate_diff";
      const call = ToolCall.make({ actor: lead, tool });

      assert.equal(
        yield* door.mutate(seal.id, call, () =>
          Effect.succeed({ out: "open" })
        ),
        "open"
      );

      const held = yield* Deferred.make<true>();
      const release = yield* Deferred.make<true>();

      const holder = yield* Effect.forkChild(
        door.mutate(seal.id, BackgroundWrite.make({}), () =>
          Deferred.succeed(held, true).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({ out: "held" })
          )
        )
      );

      yield* Deferred.await(held);

      yield* Effect.gen(function* whileHeld() {
        let entered = false;

        const queued = yield* Effect.forkChild(
          door
            .mutate(seal.id, call, () =>
              Effect.sync(() => {
                entered = true;

                return { out: "ran" };
              })
            )
            .pipe(Effect.result),
          { startImmediately: true }
        );

        assert.equal(queued.pollUnsafe(), undefined);
        assert.equal(entered, false);

        yield* TestClock.adjust("100 millis");
        assert.equal(queued.pollUnsafe(), undefined);
        yield* Deferred.succeed(release, true);
        assert.equal(yield* Fiber.join(holder), "held");

        assert.deepEqual(
          yield* Fiber.join(queued),
          Result.fail(new Lockdown({ agent: lead.agent, seal: seal.id, tool }))
        );
        assert.equal(entered, false);
      }).pipe(Effect.ensuring(Deferred.succeed(release, true)));
    }).pipe(
      Effect.provide(reviewLayer.pipe(Layer.provideMerge(testPlatform))),
      Effect.provideService(Host, host),
      Effect.provide(TestClock.layer()),
      Effect.scoped
    )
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

test("an installed dependency is read only when its resolved path is inside the repository, in an ignored dependency directory, and not secret-like", async () => {
  const outside = mkdtempSync(join(tmpdir(), "directorate-out-"));
  dirs.push(outside);
  writeFileSync(join(outside, "index.js"), "OUTSIDE\n");

  const dir = repo({
    ".gitignore": "node_modules/\nnotes/\n",
    "src/x.ts": "x\n",
  });

  const seal = await run(
    createSeal({
      mode: "default",
      owner: lead,
      repo: dir,
      target: { commit: "HEAD", kind: "commit" },
    })
  );

  write(dir, ".env", "API_KEY=leak\n");
  write(dir, "vendor/lib/index.js", "unignored\n");
  write(dir, "notes/lib/index.js", "ignored, not a dependency\n");
  write(dir, "node_modules/.store/pkg/index.js", "stored\n");
  mkdirSync(join(dir, "node_modules/secret"), { recursive: true });
  directoryLink(outside, join(dir, "node_modules/out"));
  directoryLink(join(dir, "notes/lib"), join(dir, "node_modules/notes"));

  if (windows) {
    directoryLink(join(dir, ".git"), join(dir, "node_modules/secret/link"));
  } else {
    symlinkSync("../../.env", join(dir, "node_modules/secret/link"));
  }

  mkdirSync(join(dir, "app/node_modules"), { recursive: true });
  directoryLink(
    join(dir, "node_modules/.store/pkg"),
    join(dir, "app/node_modules/pkg")
  );

  await assert.rejects(
    run(readable(seal, "node_modules/out/index.js")),
    /node_modules\/out\/index\.js resolves outside the repository/u
  );
  await assert.rejects(
    run(readable(seal, "node_modules/notes/index.js")),
    /node_modules\/notes\/index\.js resolves to a withheld path/u
  );
  await assert.rejects(
    run(
      readable(
        seal,
        windows ? "node_modules/secret/link/config" : "node_modules/secret/link"
      )
    ),
    /resolves to a withheld path/u
  );
  await assert.rejects(
    run(readable(seal, "vendor/lib/index.js")),
    /vendor\/lib\/index\.js not found at the seal/u
  );
  assert.deepEqual(await run(readable(seal, "app/node_modules/pkg/index.js")), {
    content: "stored\n",
    live: true,
  });
});

test("SHA-256 repositories: a first-commit-to-be and a root commit seal against their own empty tree", async () => {
  const dir = mkdtempSync(join(tmpdir(), "directorate-repo-"));
  dirs.push(dir);
  initFixtureRepo(dir, "sha256");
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

test("store: malformed seals and ledgers are damaged, not defaults", async () => {
  const dir = repo();
  write(dir, "src/math.ts", `${MATH}// edit\n`);
  const seal = await local(dir);
  const file = join(state, seal.id, "seal.json");
  const stored = JSON.parse(readFileSync(file, "utf-8"));
  const { gen: _gen, ...withoutGen } = stored;

  // A non-ISO deadline used to parse as NaN, which made the deadline filing report at once.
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
