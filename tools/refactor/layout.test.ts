import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkLayout,
  readLayout,
  scanTree,
} from "../../packages/opencode-directorate/test/architecture-graph.ts";

const markdown =
  "# Intro\n\nKeep $& unchanged.\n\n## Layout\n\nOld.\n\n## Next\n\nKeep this, too.\n";

const generator = fileURLToPath(new URL("layout.ts", import.meta.url));
const failIfRead = () => assert.fail("lane mode read the generated document");

const createWorktree = () => {
  const worktree = mkdtempSync(path.join(tmpdir(), "directorate-layout-"));
  const packageRoot = path.join(worktree, "packages/opencode-directorate");
  const srcRoot = path.join(packageRoot, "src");
  const doc = path.join(packageRoot, "ARCHITECTURE.md");

  const write = (file: string, text: string) => {
    const destination = path.join(packageRoot, file);
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, text);
  };

  write("ARCHITECTURE.md", markdown);
  write("layout/root.json", '{"files":{"index.ts":""}}');
  write(
    "layout/platform.json",
    '{"band":0,"files":{"platform.ts":"","nested/data.ts*":"data $& note"}}'
  );
  write("layout/seal.json", '{"band":2,"files":{"seal.ts":""}}');
  write("src/index.ts", "");
  write("src/platform/platform.ts", "");
  write("src/platform/nested/data.ts", "");
  write("src/seal/seal.ts", "");

  return { doc, packageRoot, srcRoot, worktree, write };
};

test("layout generation targets a worktree, changes only Layout, and is idempotent", (t) => {
  const { doc, worktree } = createWorktree();
  t.after(() => rmSync(worktree, { force: true, recursive: true }));

  const run = (...args: string[]) =>
    spawnSync(process.execPath, [generator, "--worktree", worktree, ...args], {
      cwd: worktree,
      encoding: "utf-8",
      env: { ...process.env, SEM_LANE: "1" },
    });

  const stale = run("--check");
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /ARCHITECTURE\.md Layout is stale/u);
  assert.equal(readFileSync(doc, "utf-8"), markdown);

  const written = run();
  assert.equal(written.status, 0, written.stderr);
  const generated = readFileSync(doc, "utf-8");
  const stamp = statSync(doc).mtimeMs;
  assert.match(generated, /nested\/\n.*data\.ts\* +data \$& note/u);
  assert.equal(
    generated.replace(/(?<=## Layout\n)[\s\S]*(?=## Next)/u, "\nOld.\n\n"),
    markdown
  );

  const repeated = run();
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.equal(readFileSync(doc, "utf-8"), generated);
  assert.equal(statSync(doc).mtimeMs, stamp);

  const checked = run("--check");
  assert.equal(checked.status, 0, checked.stderr);
});

test("lane mode skips stale Markdown but still detects manifest omissions, additions, and bad band edges", (t) => {
  const { packageRoot, srcRoot, worktree, write } = createWorktree();
  t.after(() => rmSync(worktree, { force: true, recursive: true }));

  const verify = (lane: boolean, readMarkdown: () => string) =>
    checkLayout(scanTree(srcRoot), readLayout(packageRoot), readMarkdown, lane);

  assert.deepEqual(
    verify(false, () => markdown),
    ["ARCHITECTURE.md Layout is stale; run node tools/refactor/layout.ts"]
  );
  assert.deepEqual(verify(true, failIfRead), []);

  write(
    "layout/platform.json",
    '{"band":0,"files":{"platform.ts":"","missing.ts":""}}'
  );
  write("src/platform/platform.ts", 'import "../seal/seal.ts";');
  assert.deepEqual(verify(true, failIfRead), [
    "platform/missing.ts: listed in a Layout manifest but not under src/",
    "platform/nested/data.ts: missing from the Layout manifests",
    "platform/platform.ts -> seal/seal.ts: seal is in a higher band than platform",
  ]);
});
