import { test } from "bun:test";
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

import { Effect } from "effect";

import { testPath } from "./git-path.ts";
import { execute, platform, scheduleJobs } from "./run.ts";

const pkg = path.resolve(import.meta.dirname, "../..");
const [isolate] = process.argv.slice(2);

const order = async (concurrency: number) => {
  const events: string[] = [];

  await Effect.runPromise(
    scheduleJobs(["first", "second"], concurrency, (job) =>
      Effect.gen(function* recordLifecycle() {
        events.push(`start ${job}`);

        if (job === "first") {
          yield* Effect.yieldNow;
        }

        events.push(`finish ${job}`);
      })
    )
  );

  return events;
};

if (isolate === undefined) {
  test("the package scheduler starts another job before the first completes only when it has a free slot", async () => {
    assert.deepEqual(await order(1), [
      "start first",
      "finish first",
      "start second",
      "finish second",
    ]);
    assert.deepEqual(await order(2), [
      "start first",
      "start second",
      "finish second",
      "finish first",
    ]);
  });

  test("stress seeds reach workers, and a failed shard command replays", () => {
    const scratch = mkdtempSync(path.join(tmpdir(), "directorate stress-"));
    const first = path.join(scratch, "a.test.ts");
    const second = path.join(scratch, "b.test.ts");

    const probe = `
import { expect, test } from "bun:test";
const seed = process.env.DIRECTORATE_DISPATCH_SEED;
`;

    try {
      writeFileSync(
        first,
        `${probe}
test("the first worker uses the pass seed for every stress property", () => {
  expect(process.env.DIRECTORATE_SCHEDULE_SEED).toBe(seed);
  expect(process.env.SHIP_HANDOFF_SEED).toBe(seed);
  expect(process.env.SHIP_HANDOFF_REPLAY).toBeUndefined();
  expect(process.env.SHIP_HANDOFF_RUNS).toBeUndefined();
  expect(["911", "912"]).toContain(seed);
});
`
      );
      writeFileSync(
        second,
        `${probe}
test("second worker observes pass seed", () => {
  if (seed === "911") {
    throw new Error("fixture failure for seed 911");
  }
  expect(seed).toBe("912");
});
`
      );

      const options = {
        cwd: pkg,
        encoding: "utf-8",
        env: {
          ...process.env,
          SHIP_HANDOFF_REPLAY: "local replay must not leak",
          SHIP_HANDOFF_RUNS: "999",
        },
        timeout: 10_000,
      } as const;

      const launch = (seed: string, jobs: string) =>
        spawnSync(
          process.execPath,
          [
            "test/run.ts",
            "--stress-seed",
            seed,
            "--jobs",
            jobs,
            "--",
            first,
            second,
          ],
          options
        );

      const failed = launch("911", "1");
      assert.equal(failed.status, 1, failed.stdout + failed.stderr);
      assert.doesNotMatch(failed.stdout + failed.stderr, /✔/u);
      assert.match(failed.stderr, /✖ 1 of 2 Bun test jobs failed/u);
      assert.match(failed.stderr, /fixture failure for seed 911/u);

      const command =
        /Replay shard from [^:]+: (?<command>.* --shard 1 -- .*)/u.exec(
          failed.stderr
        )?.groups?.command;

      assert.ok(command, failed.stderr);
      assert.match(command, /--stress-seed 911 --jobs 1 --shard 1/u);

      const replay = spawnSync("sh", ["-c", command], options);
      assert.equal(replay.status, 1, replay.stdout + replay.stderr);
      assert.doesNotMatch(replay.stdout + replay.stderr, /✔/u);
      assert.match(replay.stderr, /✖ 1 of 1 Bun test jobs failed/u);
      assert.match(replay.stderr, /fixture failure for seed 911/u);

      const passed = launch("912", "2");
      assert.equal(passed.status, 0, passed.stdout + passed.stderr);
      assert.equal(passed.stderr, "");
      assert.match(passed.stdout, /2 tests passed.*\(2 jobs\)/u);
    } finally {
      rmSync(scratch, { recursive: true });
    }
  }, 35_000);

  test("the selected runner executes a bare TypeScript test leaf", () => {
    const result = spawnSync(
      process.execPath,
      ["test/run.ts", "--selected", "test/pure-seal/repo-path.ts"],
      { cwd: pkg, encoding: "utf-8", timeout: 10_000 }
    );

    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /✔ [1-9]\d* tests passed.*\(1 jobs\)/u);
  });

  test("the positive package launcher keeps a caller's Git ignore out of Bun workers", () => {
    const home = mkdtempSync(path.join(tmpdir(), "directorate-ci-home-"));

    try {
      mkdirSync(path.join(home, "git"));
      writeFileSync(path.join(home, "git", "ignore"), "src/\n");

      const result = spawnSync(process.execPath, [import.meta.filename, home], {
        encoding: "utf-8",
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          XDG_CONFIG_HOME: home,
        },
        timeout: 60_000,
      });

      assert.ok(!readdirSync(home).some((name) => name.startsWith("suite-")));
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /^bun test v/u);
      assert.match(
        result.stderr,
        /^\n 18 pass\n 0 fail\nRan 18 tests across 1 file\. \[[^\]]+\]\n$/u
      );
    } finally {
      rmSync(home, { recursive: true });
    }
  });
} else {
  await Effect.runPromise(
    testPath.pipe(
      Effect.flatMap((testBin) =>
        execute({
          args: ["test/run.ts", "--only-failures", "test/harness.test.ts"],
          command: "bun",
          cwd: pkg,
          isolateTemp: isolate,
          quietStderr: false,
          testBin,
        })
      ),
      Effect.scoped,
      Effect.provide(platform)
    )
  );
}
