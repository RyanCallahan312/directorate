import { onTestFinished, test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import path from "node:path";

import {
  changedFiles,
  controlsFallback,
  defaultRef,
  needsGuiBuild,
  packageRoot,
  reachedFrom,
  selectTests,
} from "./changed.ts";

const pick = (...files: string[]) => selectTests(new Set(files));
const controlReason = (file: string) => controlsFallback(new Set([file]));

test("an edit to a bare test leaf selects that leaf instead of its wrapper", () => {
  const leaf = "test/pure-seal/repo-path.ts";

  assert.deepEqual(pick(leaf), {
    deferred: [],
    reason: undefined,
    tests: [leaf],
  });
  assert.equal(controlReason(leaf), undefined);
  assert.deepEqual(pick(leaf, "test/pure-seal.test.ts").tests, [
    "test/pure-seal.test.ts",
  ]);
});

test("a selected plugin leaf imports the harness its wrapper loads", () => {
  const leaf = "test/plugin-core/hook-bounds.test.ts";

  assert.deepEqual(pick(leaf), {
    deferred: [],
    reason: undefined,
    tests: [leaf],
  });
  assert.ok(reachedFrom(leaf).has("test/harness.ts"));
});

test("direct and transitive runtime consumers are selected, and controls fall back", () => {
  const cases: readonly (readonly [string, ...string[]])[] = [
    [
      "agents/directorate_seat.md",
      "test/package-contract.test.ts",
      "test/records-store/agents-access.test.ts",
      "test/plugin-review/children.test.ts",
      "test/surface.test.ts",
    ],
    ["skills/directorate-lenses/SKILL.md", "test/package-contract.test.ts"],
    [
      "test/stored/ledger.json",
      "test/contracts.test.ts",
      "test/dispatch-services/ship-transitions.test.ts",
      "test/records-store/records-fixes.test.ts",
      "test/records-store/records-journal.test.ts",
    ],
    [
      "test/stored/seal.json",
      "test/contracts.test.ts",
      "test/git-tools/seal-aggregate.test.ts",
      "test/records-store/records-journal.test.ts",
    ],
    ["test/stored/surface.json", "test/surface.test.ts"],
    ["directorate.example.json", "test/plugin-settings.test.ts"],
    [
      "test/machines/fixtures/machine-aliases.mts",
      "test/machines-inventory.test.ts",
    ],
    ["test/wire/worker.ts", "test/wire-compatibility.test.ts"],
    ["test/overlap/run.ts", "test/reload-overlap.test.ts"],
    [
      "vite.config.ts",
      "test/package-contract.test.ts",
      "test/plugin-settings.test.ts",
    ],
  ];

  for (const [file, ...expected] of cases) {
    const { reason, tests } = pick(file);
    assert.equal(reason, undefined, file);

    for (const entry of expected) {
      assert.ok(
        tests.includes(entry) ||
          tests.some((testFile) => reachedFrom(testFile).has(entry)),
        `${file} did not select ${entry}`
      );
    }

    assert.match(controlReason(file) ?? "", /runtime or control input/u, file);
  }
});

test("computed imports and build inputs reach their callers", () => {
  const { tests } = pick("src/platform/change-bulletin.ts");
  assert.ok(tests.includes("test/pure-review/review-bulletin.ts"));

  const gui = pick("src/gui.ts");
  assert.equal(gui.reason, undefined);
  assert.ok(gui.tests.includes("test/package-contract.test.ts"));
  assert.ok(gui.tests.includes("test/plugin-settings.test.ts"));
  assert.ok(gui.deferred.includes("machine inventory"));
  assert.ok(gui.deferred.includes("codec inventory"));
  assert.ok(
    selectTests(new Set(["src/gui.ts"]), true).tests.includes(
      "test/machines-inventory.test.ts"
    )
  );
  assert.ok(
    selectTests(new Set(["src/gui.ts"]), true).tests.includes(
      "test/arbitraries-inventory.test.ts"
    )
  );
});

test("a changed GUI bundle selects its consumers even if removed", () => {
  const file = "dist/gui-experimental.cjs";
  const { reason, tests } = pick(file);

  assert.ok(tests.includes("test/package-contract.test.ts"));
  assert.ok(tests.includes("test/plugin-settings.test.ts"));
  assert.equal(
    reason,
    existsSync(new URL(`../${file}`, import.meta.url))
      ? undefined
      : `deleted or missing input: ${file}`
  );
  assert.ok(controlReason(file));
});

test("changed tests rebuild the GUI for its consumers and source inputs", () => {
  for (const file of [
    "test/package-contract.test.ts",
    "test/plugin-settings.test.ts",
    "src/gui.ts",
    "src/feature/settings/configure-client.ts",
    "vite.config.ts",
    "package.json",
  ]) {
    assert.ok(needsGuiBuild(new Set([file]), pick(file).tests), file);
  }

  assert.ok(
    needsGuiBuild(new Set(["src/feature/settings/configure-client.ts"]), [
      "test/surface.test.ts",
    ])
  );
  assert.ok(!needsGuiBuild(new Set(), []));
  const leaf = "test/pure-seal/repo-path.ts";
  assert.ok(!needsGuiBuild(new Set([leaf]), pick(leaf).tests));
});

test("missing, unknown, manifest, and root lockfile inputs explain the full fallback", () => {
  for (const [file, expected] of [
    ["test/stored/deleted-fixture.json", "deleted or missing input"],
    ["CHANGELOG.md", undefined],
    ["package.json", "shared input"],
    ["../../bun.lock", "shared input"],
  ] as const) {
    const { reason, tests } = pick(file);

    if (expected === undefined) {
      assert.equal(reason, undefined);
      assert.equal(controlReason(file), undefined);
      assert.deepEqual(tests, []);
      continue;
    }

    assert.equal(reason, `${expected}: ${file}`);
    assert.equal(controlReason(file), reason);
    assert.ok(tests.includes("test/pure-seal.test.ts"));
    assert.ok(tests.includes("test/package-contract.test.ts"));
    assert.ok(tests.includes("test/reload-overlap.test.ts"));
    assert.ok(tests.includes("test/ci/run.test.ts"));
  }
});

test("Git changes include committed, staged, unstaged, deleted and nonignored new paths from the integration base", () => {
  const root = mkdtempSync(path.join(tmpdir(), "directorate-changed-"));
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));

  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf-8",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: devNull,
        GIT_CONFIG_NOSYSTEM: "1",
      },
    }).trim();

  git("init", "--quiet", "--initial-branch=topic");
  git("config", "user.name", "Changed Test");
  git("config", "user.email", "test@example.invalid");

  const pkg = path.join(root, "packages", "directorate");
  mkdirSync(path.join(pkg, "dist"), { recursive: true });
  writeFileSync(path.join(root, ".gitignore"), "dist/\n");
  writeFileSync(path.join(root, "bun.lock"), "base");
  writeFileSync(path.join(pkg, "deleted.ts"), "");
  writeFileSync(path.join(pkg, "staged.ts"), "base");
  git("add", ".");
  git("commit", "--quiet", "-m", "Integration");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

  writeFileSync(path.join(pkg, "commit.ts"), "");
  git("add", ".");
  git("commit", "--quiet", "-m", "Topic");
  git("tag", "v0.2.2");

  writeFileSync(path.join(pkg, "staged.ts"), "staged");
  git("add", ".");
  // The index changed even though the working copy matches the merge base.
  writeFileSync(path.join(pkg, "staged.ts"), "base");
  writeFileSync(path.join(root, "bun.lock"), "updated");
  writeFileSync(path.join(pkg, "new\nfile.ts"), "");
  rmSync(path.join(pkg, "deleted.ts"));

  writeFileSync(path.join(pkg, "dist", "ignored.cjs"), "");
  writeFileSync(path.join(pkg, "dist", "gui-experimental.cjs"), "");
  git("add", "--force", "packages/directorate/dist/gui-experimental.cjs");

  assert.equal(defaultRef(pkg), base);
  assert.deepEqual(
    changedFiles(base, pkg),
    new Set([
      "../../bun.lock",
      "commit.ts",
      "deleted.ts",
      "dist/gui-experimental.cjs",
      "new\nfile.ts",
      "staged.ts",
    ])
  );

  git("remote", "add", "origin", root);
  git("update-ref", "refs/remotes/origin/topic", "HEAD");
  git("branch", "--set-upstream-to=origin/topic");
  assert.equal(defaultRef(pkg), git("rev-parse", "HEAD"));

  // The dependency graph can be reused, but reporting a removed input must
  // still consult the filesystem on each call.
  const newFile = path.join(pkg, "new\nfile.ts");
  const relative = path.relative(packageRoot, newFile);
  assert.equal(pick(relative).reason, `shared input: ${relative}`);
  rmSync(newFile);
  assert.equal(pick(relative).reason, `deleted or missing input: ${relative}`);
});
