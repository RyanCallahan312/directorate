import { test } from "bun:test";
// Review targets: auto, range, PR, and commit seals, shallow clones, submodules, SHA-256 repositories, the store.
import assert from "node:assert/strict";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import type { Plugin } from "@opencode/plugin/effect";
import { fromPartial } from "@total-typescript/shoehorn";
import {
  DateTime,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Path,
  Result,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";

import { EntryIdSchema } from "../../src/ledger/entry.ts";
import { UnreadableFile } from "../../src/platform/git/command.ts";
import { Host, Worktree } from "../../src/platform/platform.ts";
import { RecordDamaged } from "../../src/records/record-errors.ts";
import { Records } from "../../src/records/records.ts";
import { finalize } from "../../src/report/filing.ts";
import {
  NotInSeal,
  readable,
  sealedFile,
  Withheld,
} from "../../src/seal/content.ts";
import { BackgroundWrite, Lockdown, ToolCall } from "../../src/seal/door.ts";
import {
  currentFingerprint,
  FreshnessUnchecked,
} from "../../src/seal/freshness.ts";
import { InvalidTarget } from "../../src/seal/resolved-ends.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { changesSinceSeal } from "../../src/seal/seal.ts";
import { ReviewDoor, sessionsBase } from "../../src/seal/sessions.ts";
import { history, renderRegions } from "../../src/seal/views.ts";
import { createSeal } from "../capture-fixtures.ts";
import { coldReviewLayer } from "../cold-prep.ts";
import {
  makeScratchDir,
  readText,
  writeBytes,
  writeText,
  writeTree,
} from "../effect-test.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";
import { initFixtureRepo } from "../git-fixture.ts";
import { runPromise } from "../logs.ts";
import { expectFailure } from "../machine-protocol.ts";
import { recordFixture } from "../record-fixture.ts";
import {
  MATH,
  captureLocal,
  diffFile,
  directoryLink,
  g,
  join,
  lead,
  leadOf,
  loadLedger,
  loadSeal,
  local,
  makeExecutable,
  present,
  repo,
  run,
  scopedReviewTest,
  scratchRepo,
  state,
  testPlatform,
  windows,
  withGh,
  write,
} from "../review-support.ts";
import { makeTestDir } from "../scratch.ts";

const isMissingHistory = Schema.is(
  Schema.TaggedStruct("MissingHistory", {
    message: Schema.String,
  })
);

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

test("the reported door skips background writes and keeps the stored seal unchanged", async () => {
  // SAFETY: hydrating this reported review only needs the location and its marker lookup during the epilogue.
  const host = fromPartial<Plugin.Context>({
    location: { directory: "/test" },
    session: {
      instructions: { entry: { list: () => Effect.succeed([]) } },
    },
  });

  await run(
    Effect.gen(function* reportedDoor() {
      const store = yield* recordFixture;
      const door = yield* sessionsBase;

      const seal = bareSeal({
        reportedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
      });

      yield* store.create(
        seal.id,
        store.commit(seal.id, { ledger: emptyLedger, seal, out: undefined })
      );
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
      assert.deepEqual(seen, []);
      assert.deepEqual(yield* store.load(seal.id), seal);
    }).pipe(
      Effect.provide(Layer.fresh(coldReviewLayer)),
      Effect.provideService(Host, host)
    )
  );
});

test("a tool queued before lockdown is refused at admission after its deadline", async () => {
  // SAFETY: an unarmed review only reads the host's location while opening here.
  const host = fromPartial<Plugin.Context>({
    location: { directory: "/test" },
  });

  await runPromise(
    Effect.gen(function* admissionClock() {
      const door = yield* ReviewDoor;
      const store = yield* recordFixture;
      const start = DateTime.makeUnsafe("2026-01-01T00:00:00Z");

      const seal = bareSeal({
        createdAt: start,
        deadline: DateTime.add(start, { milliseconds: 100 }),
        id: SealIdSchema.make("directorate-20260101000000-d10c01"),
        ownerSession: lead.session,
      });

      yield* TestClock.setTime(DateTime.toEpochMillis(start));
      yield* store.create(
        seal.id,
        store.commit(seal.id, { ledger: emptyLedger, seal, out: undefined })
      );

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
      Effect.provide(coldReviewLayer.pipe(Layer.provideMerge(testPlatform))),
      Effect.provideService(Host, host),
      Effect.provide(TestClock.layer()),
      Effect.scoped
    )
  );
});

test(
  "auto target: local changes if any, else the branch against the default branch",
  scopedReviewTest(function* autoTarget() {
    const path = yield* Path.Path;
    const dir = yield* scratchRepo();
    g(dir, "checkout", "-q", "-b", "feat");
    yield* writeText(path.join(dir, "src/math.ts"), `${MATH}// feat\n`);
    g(dir, "commit", "-qam", "feat");

    const s1 = yield* createSeal({
      mode: "standard",
      owner: lead,
      repo: dir,
      target: { kind: "auto" },
    });

    assert.match(s1.description, /^branch 1 commit ahead of main \(/u);
    assert.match(yield* readText(yield* diffFile(s1)), /\+\/\/ feat/u);
    yield* writeText(path.join(dir, "src/new.ts"), "export const n = 1\n");

    const s2 = yield* createSeal({
      mode: "standard",
      owner: lead,
      repo: dir,
      target: { kind: "auto" },
    });

    assert.match(
      s2.description,
      /^branch 1 commit ahead of main plus local changes/u
    );
    const d2 = yield* readText(yield* diffFile(s2));
    assert.ok(
      d2.includes("+// feat") && d2.includes("+export const n = 1"),
      "branch commits and local edits are both reviewed"
    );
    const dir2 = yield* scratchRepo();
    yield* writeText(path.join(dir2, "src/math.ts"), "x\n");

    const descriptionResult = yield* createSeal({
      mode: "standard",
      owner: lead,
      repo: dir2,
      target: { kind: "auto" },
    });

    assert.match(descriptionResult.description, /^local changes/u);

    const s3 = yield* createSeal({
      mode: "standard",
      owner: lead,
      repo: dir,
      target: { base: "@default", kind: "range" },
    });

    assert.match(s3.description, /^main\.\.\.HEAD/u);
  })
);

test("auto target: without a known default branch, committed work asks for a base instead of sealing local-only", async () => {
  const dir = repo();
  g(dir, "branch", "-m", "main", "trunk");
  g(dir, "checkout", "-q", "-b", "feat");
  write(dir, "src/math.ts", `${MATH}// feat\n`);
  g(dir, "commit", "-qam", "feat");
  write(dir, "package-lock.json", "{ }\n");

  const seal = (target: { kind: "auto" | "local" }) =>
    createSeal({ mode: "standard", owner: lead, repo: dir, target });

  const unknownBase = expectFailure(
    await run(Effect.exit(seal({ kind: "auto" }))),
    Schema.is(InvalidTarget)
  );

  assert.match(
    unknownBase.message,
    /Cannot find the default branch.*which base.*local scope/u
  );

  const localSeal = await run(seal({ kind: "local" }));
  assert.deepEqual(
    localSeal.files.map((f) => f.path),
    ["package-lock.json"],
    "explicit local still reviews uncommitted changes"
  );

  // Unrelated histories have no merge base: ask, rather than diffing the tips.
  g(dir, "checkout", "-q", "--orphan", "main");
  g(dir, "commit", "-qm", "unrelated");
  g(dir, "checkout", "-q", "feat");

  const unrelated = expectFailure(
    await run(Effect.exit(seal({ kind: "auto" }))),
    isMissingHistory
  );

  assert.match(unrelated.message, /share no history/u);

  // Before the first commit, there is no branch to compare: local changes are the target.
  const unborn = makeTestDir("directorate-repo-");
  g(unborn, "init", "-q", "-b", "trunk");
  write(unborn, "a.ts", "export const a = 1\n");

  const first = await run(
    createSeal({
      mode: "standard",
      owner: lead,
      repo: unborn,
      target: { kind: "auto" },
    })
  );

  assert.match(first.description, /^local changes/u);
});

test(
  "path policy: symlinked parents withheld; secrets through symlinks, .git, and unignored live files refused",
  scopedReviewTest(function* worktreePathPolicy() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const outside = yield* makeScratchDir("directorate-out-");
    yield* writeText(path.join(outside, "a.ts"), "OUTSIDE-SECRET\n");

    const dir = yield* scratchRepo({
      ".gitignore": "notes/\nnode_modules/\n",
      "lib/a.ts": "inside\n",
      "src/x.ts": "x\n",
    });

    yield* fs.remove(path.join(dir, "lib"), { recursive: true });
    directoryLink(outside, path.join(dir, "lib"));
    const seal = yield* captureLocal(dir);

    const blob =
      (yield* readText(yield* diffFile(seal))) +
      ((yield* sealedFile(seal, "lib/a.ts")) ?? "");

    assert.ok(
      !blob.includes("OUTSIDE-SECRET"),
      "never read through a symlinked directory"
    );

    const dir2 = yield* scratchRepo({
      ".gitignore": "notes/\nnode_modules/\n",
      "src/x.ts": "x\n",
    });

    yield* writeTree(dir2, {
      ".env": "API_KEY=leak\n",
      "node_modules/lib/index.js": "module.exports = 1\n",
      "wip.ts": "untracked\n",
    });
    yield* fs.makeDirectory(path.join(dir2, "notes"));
    directoryLink(path.join(dir2, "src"), path.join(dir2, "notes/link"));

    const c = yield* createSeal({
      mode: "standard",
      owner: lead,
      repo: dir2,
      target: { commit: "HEAD", kind: "commit" },
    });

    const ignored = expectFailure(
      yield* Effect.exit(readable(c, "notes/link/x.ts")),
      Schema.is(NotInSeal)
    );

    assert.match(
      ignored.message,
      /not found at the seal/u,
      "ignored non-dependency files are not readable"
    );
    yield* fs.makeDirectory(path.join(dir2, "node_modules/evil"), {
      recursive: true,
    });
    const hiddenLink = "node_modules/evil/link";

    if (windows) {
      directoryLink(path.join(dir2, ".git"), path.join(dir2, hiddenLink));
    } else {
      yield* fs.symlink("../../.env", path.join(dir2, hiddenLink));
    }

    const linkedSecret = expectFailure(
      yield* Effect.exit(
        readable(c, windows ? `${hiddenLink}/config` : hiddenLink)
      ),
      Schema.is(Withheld)
    );

    assert.match(
      linkedSecret.message,
      /withheld/u,
      "a dependency symlink to a secret is withheld"
    );

    const gitConfig = expectFailure(
      yield* Effect.exit(readable(c, ".git/config")),
      Schema.is(Withheld)
    );

    assert.match(gitConfig.message, /withheld/u);

    const untracked = expectFailure(
      yield* Effect.exit(readable(c, "wip.ts")),
      Schema.is(NotInSeal)
    );

    assert.match(untracked.message, /not found at the seal/u);
    const liveResult = yield* readable(c, "node_modules/lib/index.js");
    assert.equal(liveResult.live, true);
    // Bun and pnpm link a workspace's packages into a store; git refuses paths beyond the link, so the target is checked.
    yield* writeText(
      path.join(
        dir2,
        "node_modules/.bun/pkg@1.0.0+abc123/node_modules/pkg/index.js"
      ),
      "module.exports = 2\n"
    );
    yield* fs.makeDirectory(path.join(dir2, "app/node_modules"), {
      recursive: true,
    });
    directoryLink(
      path.join(dir2, "node_modules/.bun/pkg@1.0.0+abc123/node_modules/pkg"),
      path.join(dir2, "app/node_modules/pkg")
    );
    assert.deepEqual(yield* readable(c, "app/node_modules/pkg/index.js"), {
      content: "module.exports = 2\n",
      live: true,
    });

    const missing = expectFailure(
      yield* Effect.exit(readable(c, "app/node_modules/pkg/missing.js")),
      Schema.is(NotInSeal)
    );

    assert.match(missing.message, /not found/u);
  })
);

test(
  "an installed dependency is read only when its resolved path is inside the repository, in an ignored dependency directory, and not secret-like",
  scopedReviewTest(function* dependencyPathPolicy() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const outside = yield* makeScratchDir("directorate-out-");
    yield* writeText(path.join(outside, "index.js"), "OUTSIDE\n");

    const dir = yield* scratchRepo({
      ".gitignore": "node_modules/\nnotes/\n",
      "src/x.ts": "x\n",
    });

    const seal = yield* createSeal({
      mode: "standard",
      owner: lead,
      repo: dir,
      target: { commit: "HEAD", kind: "commit" },
    });

    yield* writeTree(dir, {
      ".env": "API_KEY=leak\n",
      "vendor/lib/index.js": "unignored\n",
      "notes/lib/index.js": "ignored, not a dependency\n",
      "node_modules/.store/pkg/index.js": "stored\n",
    });
    yield* fs.makeDirectory(path.join(dir, "node_modules/secret"), {
      recursive: true,
    });
    directoryLink(outside, path.join(dir, "node_modules/out"));
    directoryLink(
      path.join(dir, "notes/lib"),
      path.join(dir, "node_modules/notes")
    );

    if (windows) {
      directoryLink(
        path.join(dir, ".git"),
        path.join(dir, "node_modules/secret/link")
      );
    } else {
      yield* fs.symlink(
        "../../.env",
        path.join(dir, "node_modules/secret/link")
      );
    }

    yield* fs.makeDirectory(path.join(dir, "app/node_modules"), {
      recursive: true,
    });
    directoryLink(
      path.join(dir, "node_modules/.store/pkg"),
      path.join(dir, "app/node_modules/pkg")
    );

    const escaped = expectFailure(
      yield* Effect.exit(readable(seal, "node_modules/out/index.js")),
      Schema.is(NotInSeal)
    );

    assert.match(
      escaped.message,
      /node_modules\/out\/index\.js resolves outside the repository/u
    );

    const notes = expectFailure(
      yield* Effect.exit(readable(seal, "node_modules/notes/index.js")),
      Schema.is(Withheld)
    );

    assert.match(
      notes.message,
      /node_modules\/notes\/index\.js resolves to a withheld path/u
    );

    const secret = expectFailure(
      yield* Effect.exit(
        readable(
          seal,
          windows
            ? "node_modules/secret/link/config"
            : "node_modules/secret/link"
        )
      ),
      Schema.is(Withheld)
    );

    assert.match(secret.message, /resolves to a withheld path/u);

    const vendor = expectFailure(
      yield* Effect.exit(readable(seal, "vendor/lib/index.js")),
      Schema.is(NotInSeal)
    );

    assert.match(
      vendor.message,
      /vendor\/lib\/index\.js not found at the seal/u
    );
    assert.deepEqual(yield* readable(seal, "app/node_modules/pkg/index.js"), {
      content: "stored\n",
      live: true,
    });
  })
);

test("SHA-256 repositories: a first-commit-to-be and a root commit seal against their own empty tree", async () => {
  const dir = makeTestDir("directorate-repo-");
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
      mode: "standard",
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
  g(dir, "clone", "-q", "--depth=1", Bun.pathToFileURL(dir).href, shallow);

  const reviewCommit = createSeal({
    mode: "standard",
    owner: lead,
    repo: shallow,
    target: { commit: "HEAD", kind: "commit" },
  });

  const missingParent = expectFailure(
    await run(Effect.exit(reviewCommit)),
    isMissingHistory
  );

  assert.match(missingParent.message, /first parent is not available.*Deepen/u);

  g(shallow, "fetch", "-q", "--deepen=1");
  const seal = await run(reviewCommit);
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
    Bun.pathToFileURL(dir).href,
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

  const runPr = withGh(() => metadata);

  const seal = (target: Parameters<typeof createSeal>[0]["target"]) =>
    createSeal({ mode: "standard", owner: lead, repo: shallow, target });

  const rangeTarget = {
    base: "origin/main",
    head: "origin/feat",
    kind: "range",
  } as const;

  const prTarget = { kind: "pr", pr: "7" } as const;

  const missingRangeBase = expectFailure(
    await runPr(Effect.exit(seal(rangeTarget))),
    isMissingHistory
  );

  assert.match(
    missingRangeBase.message,
    /merge base of origin\/main and origin\/feat: this shallow clone.*git fetch --deepen/u
  );

  const missingPrBase = expectFailure(
    await runPr(Effect.exit(seal(prTarget))),
    isMissingHistory
  );

  assert.match(
    missingPrBase.message,
    /merge base of main and feat: this shallow clone.*git fetch --unshallow/u
  );

  g(shallow, "fetch", "-q", "--deepen=1");

  const range = await runPr(seal(rangeTarget));

  assert.deepEqual(
    range.files.map((f) => f.path),
    ["src/math.ts"],
    "only the branch's change, not main's later commit"
  );
  const pr = await runPr(seal(prTarget));
  assert.deepEqual(
    pr.files.map((f) => f.path),
    ["src/math.ts"]
  );
});

test(
  "store: malformed seals and ledgers are damaged, not defaults",
  scopedReviewTest(function* damagedRecords() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* scratchRepo();
    yield* writeText(path.join(dir, "src/math.ts"), `${MATH}// edit\n`);
    const seal = yield* captureLocal(dir);
    const file = path.join(state, seal.id, "seal.json");

    const stored = Schema.decodeSync(
      Schema.fromJsonString(
        Schema.StructWithRest(Schema.Struct({ gen: Schema.Unknown }), [
          Schema.Record(Schema.String, Schema.Json),
        ])
      )
    )(yield* fs.readFileString(file));

    const { gen: _gen, ...withoutGen } = stored;

    // A non-ISO deadline used to parse as NaN, which made the deadline filing report at once.
    const rejectsSeal = Effect.fnUntraced(function* rejectsSeal(json: string) {
      yield* fs.writeFileString(file, json);

      const damaged = expectFailure(
        yield* Effect.exit(loadSeal(seal.id)),
        Schema.is(RecordDamaged)
      );

      assert.match(damaged.message, /is damaged/u);
    });

    yield* rejectsSeal(JSON.stringify({ ...stored, deadline: "soon" }));
    yield* rejectsSeal(JSON.stringify({ ...stored, mode: "fast" }));
    yield* rejectsSeal(JSON.stringify(withoutGen));
    yield* rejectsSeal(JSON.stringify([stored]));

    const ledgerFile = path.join(state, seal.id, "ledger.json");
    yield* fs.writeFileString(
      ledgerFile,
      JSON.stringify({ entries: [{ id: EntryIdSchema.make("F1") }], notes: [] })
    );

    const damaged = expectFailure(
      yield* Effect.exit(loadLedger(seal.id)),
      Schema.is(RecordDamaged)
    );

    assert.match(damaged.message, /damaged; refusing to treat it as empty/u);
    yield* fs.remove(ledgerFile);

    const missing = expectFailure(
      yield* Effect.exit(
        Records.use((st) => st.loadLedger(seal.id, { required: true }))
      ),
      Schema.is(RecordDamaged)
    );

    assert.match(missing.message, /ledger .* missing/u);
  })
);

test(
  "worktree read errors fail the capture; withheld files are never read and secrets stay secrets",
  scopedReviewTest(function* worktreeReadErrors() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* scratchRepo();
    yield* writeText(path.join(dir, "src/locked.ts"), "export const x = 1\n");
    yield* writeBytes(path.join(dir, ".env"), new Uint8Array([0, 1, 2, 0]));

    const attempted: string[] = [];

    const failReads = Layer.effect(
      FileSystem.FileSystem,
      Effect.gen(function* failSelectedReads() {
        const native = yield* FileSystem.FileSystem;
        const paths = yield* Path.Path;

        return FileSystem.FileSystem.of({
          ...native,
          readFile: (file) => {
            const name = paths.basename(file);

            if (name === "locked.ts" || name === ".env") {
              attempted.push(name);

              return native.readFile(dir);
            }

            return native.readFile(file);
          },
        });
      })
    ).pipe(Layer.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)));

    // Build separate services so the outer test platform cannot reuse its native filesystem here.
    const layer = Layer.fresh(testPlatform).pipe(Layer.provide(failReads));

    const capture = (target: Parameters<typeof createSeal>[0]["target"]) =>
      createSeal({ mode: "deep-audit", owner: lead, repo: dir, target }).pipe(
        Effect.provide(layer)
      );

    const unreadable = expectFailure(
      yield* Effect.exit(capture({ kind: "local" })),
      Schema.is(UnreadableFile)
    );

    assert.match(unreadable.message, /Cannot read src\/locked\.ts/u);
    yield* fs.remove(path.join(dir, "src/locked.ts"));

    const paths = yield* capture({ kind: "paths" });
    assert.match(
      present(paths.files.find((f) => f.path === ".env")).excluded ?? "",
      /secret/u
    );

    const report = yield* finalize(paths, emptyLedger, {});

    assert.match(report.md, /1 changed secret-like file was withheld/u);

    const localSeal = yield* capture({ kind: "local", paths: [".env"] });

    assert.match(
      present(localSeal.files.find((f) => f.path === ".env")).excluded ?? "",
      /secret/u
    );
    assert.deepEqual(attempted, ["locked.ts"]);
  })
);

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
  assert.notEqual(seal.sigs?.["sub"], "deleted");
  assert.ok(!seal.deleted.includes("sub"));
  g(join(dir, "sub"), "checkout", "-q", c);
  const cur = await run(currentFingerprint(seal));
  assert.notEqual(cur.fingerprint, seal.fingerprint);
  const moved = await run(changesSinceSeal(seal, cur));
  assert.deepEqual(moved.listed, ["sub"]);
});
