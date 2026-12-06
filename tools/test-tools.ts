// Runs tools, CI/controls harness, skill, and oxlint-rule tests: everything runs on `bun test`
// except `tools/oxlint/directorate/**/*.test.ts` (oxlint's `RuleTester` explicitly throws on non-Node runtimes).
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import path from "node:path";

import { Effect } from "effect";

import { testPath } from "../packages/opencode-directorate/test/ci/git-path.ts";
import {
  platform,
  runBunTests,
} from "../packages/opencode-directorate/test/ci/run.ts";

const root = path.resolve(import.meta.dirname, "..");

interface Job {
  readonly args: readonly string[];
  readonly command: string;
  readonly cwd?: string;
  readonly files: readonly string[];
  readonly label: string;
}

const jobs: readonly Job[] = [
  {
    args: ["--timeout", "60000"],
    command: process.execPath,
    files: ["tools/revision.test.ts"],
    label: "tools/revision.test.ts",
  },
  {
    args: ["--max-concurrency=2", "--timeout", "60000"],
    command: process.execPath,
    files: ["packages/opencode-directorate/test/controls/harness.test.ts"],
    label: "controls/harness.test.ts",
  },
  {
    args: ["--max-concurrency=3", "--timeout", "60000"],
    command: process.execPath,
    files: ["packages/opencode-directorate/test/ci/run.test.ts"],
    label: "CI runner",
  },
  {
    args: ["--timeout", "60000"],
    command: process.execPath,
    files: ["tools/ci-reporters.test.ts"],
    label: "CI reporters",
  },
  {
    args: ["--timeout", "60000"],
    command: process.execPath,
    files: ["tools/effect-tsgo.test.ts"],
    label: "tools/effect-tsgo.test.ts",
  },
  {
    args: ["--timeout", "60000"],
    command: process.execPath,
    files: ["tools/oxlint-sentinels.test.ts"],
    label: "oxlint external rule sentinels",
  },
  {
    args: ["--timeout", "60000"],
    command: process.execPath,
    files: ["tools/doc-contract.test.ts"],
    label: "doc contracts",
  },
  {
    args: ["--timeout", "60000"],
    command: process.execPath,
    cwd: ".agents/skills/model-based-testing/scripts",
    files: ["coverage-branches.test.mjs", "parity-check.test.mjs"],
    label: "skill scripts",
  },
  {
    args: [
      "--test",
      "--test-isolation=none",
      "--test-reporter=tap",
      "--test-timeout=60000",
    ],
    command: "node",
    files: ["tools/oxlint/directorate/**/*.test.ts"],
    label: "oxlint rules",
  },
];

export const validateToolTestCoverage = (directory: string) => {
  const covered = new Set(
    jobs.flatMap((job) =>
      job.files.map((file) => path.resolve(directory, job.cwd ?? ".", file))
    )
  );

  const missing = [
    "tools/*.test.ts",
    ".agents/skills/model-based-testing/scripts/*.test.*",
  ]
    .flatMap((pattern) => [
      ...new Bun.Glob(pattern).scanSync({ cwd: directory, dot: true }),
    ])
    .filter((file) => !covered.has(path.resolve(directory, file)))
    .toSorted();

  if (missing.length > 0) {
    throw new Error(
      `tools/test-tools.ts has no jobs for: ${missing.join(", ")}`
    );
  }
};

const nodeTapBanner = "TAP version 13\n";

const nodeTapSummary =
  /1\.\.(?<tests>[1-9]\d*)\n# tests \k<tests>\n# suites 0\n# pass \k<tests>\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms \d+(?:\.\d+)?\n$/u;

export const validateNodeTest = (
  code: number,
  stdout: string,
  stderr: string
) => {
  if (code !== 0) {
    return `exit ${code}`;
  }

  if (stderr !== "") {
    return "Node emitted unexpected stderr.";
  }

  const summary = nodeTapSummary.exec(stdout);

  if (summary === null || !stdout.endsWith(summary[0])) {
    return "Node suite did not report a clean, non-empty pass.";
  }

  // RuleTester runs inside each file; Node reports one flat TAP result per file.
  const body = stdout.slice(nodeTapBanner.length, summary.index);

  const results = [
    ...body.matchAll(
      /# Subtest: (?<name>[^\r\n]+)\nok (?<index>[1-9]\d*) - \k<name>\n {2}---\n {2}duration_ms: \d+(?:\.\d+)?\n {2}type: 'test'\n {2}\.\.\.\n/gu
    ),
  ];

  if (
    !stdout.startsWith(nodeTapBanner) ||
    results.length !== Number(summary.groups?.["tests"]) ||
    results.map(([result]) => result).join("") !== body ||
    !results.every(
      ({ groups }, index) => Number(groups?.["index"]) === index + 1
    )
  ) {
    return "Node emitted unexpected TAP output.";
  }
};

const runJobs = async (gitPath: string, scratch: string) => {
  const env = {
    ...process.env,
    DIRECTORATE_SYSTEM_TMPDIR: tmpdir(),
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    PATH: gitPath,
    TEMP: scratch,
    TMP: scratch,
    TMPDIR: scratch,
  };

  const runJob = async (job: Job) => {
    const cwdArgs = job.cwd === undefined ? [] : ["--cwd", job.cwd];
    const args = [...cwdArgs, ...job.args, ...job.files];

    if (job.command === process.execPath) {
      const result = await runBunTests(args, { cwd: root, env });

      return { ...result, label: job.label };
    }

    const proc = Bun.spawn([job.command, ...args], {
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

    return {
      failure: validateNodeTest(code, stdout, stderr),
      label: job.label,
      stderr,
      stdout,
    };
  };

  const results = await Promise.allSettled(jobs.map(runJob));

  let failed = 0;

  for (const result of results) {
    if (result.status === "rejected") {
      failed += 1;
      console.error(result.reason);
      continue;
    }

    const r = result.value;

    if (r.failure !== undefined) {
      failed += 1;
      console.error(`\n✖ ${r.label}: ${r.failure}`);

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
};

if (import.meta.main) {
  validateToolTestCoverage(root);

  // On macOS, launching Bun from fixtures under the per-user system temp
  // directory contends in the kernel. Give each run a private workspace here.
  const cache = path.join(root, ".cache");
  mkdirSync(cache, { recursive: true });
  const scratch = mkdtempSync(path.join(cache, "test-tools-"));

  try {
    await Effect.runPromise(
      testPath.pipe(
        Effect.flatMap((gitPath) =>
          Effect.promise(() => runJobs(gitPath, scratch))
        ),
        Effect.scoped,
        Effect.provide(platform)
      )
    );
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
}
