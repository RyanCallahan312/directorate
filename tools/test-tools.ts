// Runs tools, CI/controls harness, skill, and oxlint-rule tests in parallel: everything runs on `bun test`
// except `tools/oxlint/directorate/**/*.test.ts` (oxlint's `RuleTester` explicitly throws on non-Node runtimes).
import { devNull } from "node:os";
import path from "node:path";

import { Effect } from "effect";

import { testPath } from "../packages/opencode-directorate/test/ci/git-path.ts";
import { platform } from "../packages/opencode-directorate/test/ci/run.ts";

const root = path.resolve(import.meta.dirname, "..");

interface Job {
  readonly args: readonly string[];
  readonly command: string;
  readonly label: string;
}

const jobs: readonly Job[] = [
  {
    args: ["test", "--timeout", "60000", "tools/revision.test.ts"],
    command: process.execPath,
    label: "tools/revision.test.ts",
  },
  {
    args: [
      "test",
      "--timeout",
      "60000",
      "tools/ci-reporters.test.ts",
      "packages/opencode-directorate/test/ci/run.test.ts",
    ],
    command: process.execPath,
    label: "tools & CI unit suites",
  },
  {
    args: [
      "test",
      "--timeout",
      "60000",
      "packages/opencode-directorate/test/controls/harness.test.ts",
    ],
    command: process.execPath,
    label: "controls/harness.test.ts",
  },
  {
    args: [
      "test",
      "--cwd",
      ".agents/skills/model-based-testing/scripts",
      "--timeout",
      "60000",
      "coverage-branches.test.mjs",
      "parity-check.test.mjs",
    ],
    command: process.execPath,
    label: "skill scripts",
  },
  {
    args: [
      "--test",
      "--test-timeout=60000",
      "tools/oxlint/directorate/**/*.test.ts",
    ],
    command: "node",
    label: "oxlint rules",
  },
];

const gitPath = await Effect.runPromise(
  testPath.pipe(Effect.scoped, Effect.provide(platform))
);

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: "1",
  PATH: gitPath,
};

const results = await Promise.all(
  jobs.map(async (job) => {
    const proc = Bun.spawn([job.command, ...job.args], {
      cwd: root,
      env,
      stderr: "pipe",
      stdin: "ignore",
      stdout: "pipe",
    });

    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);

    return { code, label: job.label, stderr, stdout };
  })
);

let failed = 0;

for (const r of results) {
  if (r.code !== 0) {
    failed += 1;
    console.error(`\n✖ ${r.label} (exit ${r.code})`);

    if (r.stdout !== "") {
      console.error(r.stdout.trimEnd());
    }

    if (r.stderr !== "") {
      console.error(r.stderr.trimEnd());
    }
  }
}

if (failed > 0) {
  process.exitCode = 1;
} else {
  console.log(`✔ tools test suites passed (${jobs.length} jobs)`);
}
