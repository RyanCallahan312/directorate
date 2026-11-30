import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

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
