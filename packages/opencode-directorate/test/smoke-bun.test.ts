// Runs the Bun smoke (`smoke-bun.ts`) under Bun's own test runner when `bun` is on the PATH, and skips, saying so,
// when it is not: the plan's final gate runs the plugin's actors under Bun, as OpenCode does.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.dirname(
  fileURLToPath(new URL("../package.json", import.meta.url))
);

const bun = spawnSync("bun", ["--version"], { encoding: "utf-8" });

test(
  "the plugin's actors run under Bun: one activation leases, serves a review and a ship, and gives the lease up",
  {
    skip:
      bun.status === 0
        ? false
        : "bun is not on the PATH: the Bun smoke did not run",
    timeout: 120_000,
  },
  () => {
    const smoke = spawnSync("bun", ["test", "./test/smoke-bun.ts"], {
      cwd: root,
      encoding: "utf-8",
      timeout: 110_000,
    });

    assert.equal(
      smoke.status,
      0,
      `bun test ./test/smoke-bun.ts failed:\n${smoke.stdout}\n${smoke.stderr}`
    );
  }
);
