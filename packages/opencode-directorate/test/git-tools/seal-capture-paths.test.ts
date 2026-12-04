import { test } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { Effect } from "effect";

import { Worktree } from "../../src/platform/worktree.ts";
import { refreshSeal } from "../../src/workflow/review/lifecycle.ts";
import { createSeal } from "../capture-fixtures.ts";
import { emptyLedger } from "../fixtures.ts";
import {
  diffFile,
  g,
  join,
  readFileSync,
  repo,
  run,
  unlinkSync,
  write,
} from "../review-support.ts";

test("paths capture enumerates scoped files, numbers chunks in file order, and leaves the patch empty", async () => {
  const withheld = "[route]/.env";
  const first = "[route]/a.ts";
  const second = "[route]/b.ts";

  const dir = repo({
    [withheld]: "SECRET\n",
    [second]: "β\n".repeat(301),
    "[route]/z.ts": "deleted\n",
    "r/not-in-scope.ts": "outside\n",
  });

  write(dir, first, "λ\n".repeat(300));
  write(dir, "r/new.ts", "outside\n");
  unlinkSync(join(dir, "[route]/z.ts"));

  const reads: string[] = [];
  const presenceChecks: string[] = [];

  const seal = await run(
    Worktree.use((worktree) =>
      createSeal({
        mode: "default",
        repo: dir,
        target: { kind: "paths", paths: ["[route]/"] },
      }).pipe(
        Effect.provideService(Worktree, {
          ...worktree,
          entry: (root, path) =>
            Effect.sync(() => reads.push(path)).pipe(
              Effect.andThen(worktree.entry(root, path))
            ),
          present: (root, path) =>
            Effect.sync(() => presenceChecks.push(path)).pipe(
              Effect.andThen(worktree.present(root, path))
            ),
        })
      )
    )
  );

  assert.deepEqual(
    seal.files.map(({ added, excluded, path, status }) => [
      path,
      status,
      added,
      excluded,
    ]),
    [
      [
        withheld,
        "unchanged",
        0,
        "[REDACTED] secret-like path: content withheld",
      ],
      [first, "modified", 300, undefined],
      [second, "unchanged", 301, undefined],
      ["[route]/z.ts", "deleted", 0, undefined],
    ]
  );
  assert.ok(
    presenceChecks.includes(withheld),
    "checked withheld path presence"
  );
  assert.ok(
    reads.includes(first) && reads.includes(second),
    "observed real reads"
  );
  assert.ok(!reads.includes(withheld), "never read withheld path bytes");
  assert.deepEqual(seal.deleted, ["[route]/z.ts"]);
  assert.deepEqual(
    seal.regions.map(({ file, id, newStart, newEnd, patchStart, patchEnd }) => [
      file,
      id,
      newStart,
      newEnd,
      patchStart,
      patchEnd,
    ]),
    [
      [first, "R1", 1, 300, 0, 0],
      [second, "R2", 1, 300, 0, 0],
      [second, "R3", 301, 301, 0, 0],
    ],
    "numbered regions by path, including the untracked file before the tracked file"
  );

  const lastKey = createHash("sha256")
    .update([second, "301", "β"].join("\0"))
    .digest("hex");

  assert.equal(seal.regions[2]?.key, lastKey);
  assert.equal(readFileSync(await run(diffFile(seal)), "utf-8"), "");
});

test("range capture keeps the resolved commit during capture and repins an empty refresh", async () => {
  const dir = repo({ "a.ts": "base\n" });
  const base = g(dir, "rev-parse", "HEAD").trim();
  g(dir, "checkout", "-qb", "topic");
  write(dir, "a.ts", "pinned\n");
  g(dir, "commit", "-qam", "pin");

  const head = g(dir, "rev-parse", "HEAD").trim();

  const seal = await run(
    createSeal(
      {
        mode: "default",
        repo: dir,
        target: { base: "main", head: "topic", kind: "range" },
      },
      () =>
        Effect.sync(() => {
          write(dir, "a.ts", "moved\n");
          g(dir, "commit", "-qam", "move");
        })
    )
  );

  assert.deepEqual(
    [seal.baseSha, seal.headSha, seal.gen, seal.refreshes],
    [base, head, 0, 0]
  );
  assert.match(
    readFileSync(await run(diffFile(seal)), "utf-8"),
    /^\+pinned$/mu
  );

  const moved = g(dir, "rev-parse", "HEAD").trim();
  g(dir, "branch", "-f", "main", "topic");

  const { seal: refreshed } = await run(refreshSeal(seal, emptyLedger));
  assert.deepEqual(
    [refreshed.baseSha, refreshed.headSha, refreshed.gen, refreshed.refreshes],
    [moved, moved, 1, 1]
  );
  assert.deepEqual(refreshed.files, []);
  assert.deepEqual(refreshed.regions, []);
});
