import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Effect } from "effect";

import { testPath } from "./git-path.ts";
import { execute, nodeTests, platform } from "./run.ts";

const cwd = path.resolve(import.meta.dirname, "../../../..");
const [bytecode] = process.argv.slice(2);

if (bytecode === undefined) {
  test("the positive package launcher keeps a caller's Git ignore out of native workers", (t) => {
    const home = mkdtempSync(path.join(tmpdir(), "directorate-ci-home-"));
    t.after(() => rmSync(home, { recursive: true }));
    mkdirSync(path.join(home, "git"));
    writeFileSync(path.join(home, "git", "ignore"), "src/\n");

    const result = spawnSync(process.execPath, [import.meta.filename, home], {
      encoding: "utf-8",
      env: {
        ...process.env,
        HOME: home,
        NODE_OPTIONS: undefined,
        NODE_TEST_CONTEXT: undefined,
        USERPROFILE: home,
        XDG_CONFIG_HOME: home,
      },
      timeout: 60_000,
    });

    assert.ok(!readdirSync(home).some((name) => name.startsWith("suite-")));
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stderr, "");
    assert.equal(
      result.stdout,
      "17 tests: 17 passed, 0 failed, 0 cancelled, 0 skipped, 0 todo\n"
    );
  });
} else {
  await Effect.runPromise(
    testPath.pipe(
      Effect.flatMap((testBin) =>
        execute({
          ...nodeTests(1, cwd, [
            "packages/opencode-directorate/test/harness.test.ts",
          ]),
          bytecode,
          testBin,
        })
      ),
      Effect.scoped,
      Effect.provide(platform)
    )
  );
}
