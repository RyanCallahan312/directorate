// Semantic-refactor acceptance: what must still equal the sem-base tag. `bun run ci:deep` runs it before the oracle;
// regular CI does not, because a later change may update the stored fixtures together with the code.
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { controls } from "../../packages/opencode-directorate/test/controls/catalog.ts";
import { gitText, resolveSemBase } from "../pinned.ts";

const root = path.resolve(import.meta.dirname, "../..");
const packageDir = "packages/opencode-directorate";
const git = (...args: string[]) => gitText(root, args);

test("the stored fixtures and host surface are unchanged from sem-base", () => {
  const fixtures = `${packageDir}/test/stored`;

  assert.equal(
    git("diff", "--name-status", resolveSemBase(root), "--", fixtures),
    ""
  );
  assert.equal(
    git("ls-files", "--others", "--exclude-standard", "--", fixtures),
    ""
  );
});

test("the live catalog retains every control caught at sem-base", () => {
  const report = git(
    "show",
    `${resolveSemBase(root)}:${packageDir}/test/controls/RESULTS.md`
  );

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
