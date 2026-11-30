import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

import { controls } from "../../packages/opencode-directorate/test/controls/catalog.ts";
import { packageDir, root } from "./ownership.ts";

const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf-8" });

test("the stored fixtures and host surface are unchanged from sem-base", () => {
  const fixtures = `${packageDir}/test/stored`;

  assert.equal(git("diff", "--name-status", "sem-base", "--", fixtures), "");
  assert.equal(
    git("ls-files", "--others", "--exclude-standard", "--", fixtures),
    ""
  );
});

test("the live catalog retains every control caught at sem-base", () => {
  const report = git("show", `sem-base:${packageDir}/test/controls/RESULTS.md`);

  const baselineIds = new Set(
    [...report.matchAll(/^\| (?<id>[A-Z]\d+[a-z]?) \|/gmu)].map(
      (match) => match.groups?.id
    )
  );

  assert.equal(baselineIds.size, 86);
  const live = new Set(controls.map(({ id }) => id));
  assert.deepEqual(
    [...baselineIds].filter((id) => !id || !live.has(id)),
    []
  );
});

test("wave exams use the questions, keys, and baseline evidence frozen before the pilot", () => {
  const frozen = "d0f609893fbcdcc2f8e4bc697af5cda5f2e31d85";

  assert.equal(
    git(
      "diff",
      "--name-status",
      frozen,
      "--",
      "refactor/exam/scores.json",
      ":(glob)refactor/exam/*/questions.md",
      ":(glob)refactor/exam/*/key.md",
      ":(glob)refactor/exam/*/baseline-*.md"
    ),
    ""
  );
});
