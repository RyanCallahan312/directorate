// Runs the entire package test suite on `bun test` (sharding pure, TypeScript-project, and harness files into
// balanced processes), with isolated Git config and resolved macOS Git binary.
import { readdirSync } from "node:fs";
import { availableParallelism, devNull } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import { Effect } from "effect";

import { testPath } from "./ci/git-path.ts";
import { platform, scheduleJobs } from "./ci/run.ts";

interface ShardSpec {
  readonly concurrent?: boolean;
  readonly countInTotal?: boolean;
  readonly env?: Record<string, string>;
  readonly files: readonly string[];
  readonly namePattern?: string;
  readonly preload?: string;
}

const HARNESS_PRELOAD = "./test/bun-harness-preload.mjs";

/** Balanced Bun shards: shared TS snapshots, preloaded harness groups, and non-harness groups. */
const bunShardGroups: readonly ShardSpec[] = [
  {
    concurrent: true,
    env: {
      DIRECTORATE_ARBITRARIES_MODE: "ts",
      DIRECTORATE_SHARED_TS_PROJECT: "1",
    },
    files: ["test/arbitraries.test.ts", "test/machines-inventory.test.ts"],
  },
  {
    env: { DIRECTORATE_ARBITRARIES_MODE: "js" },
    files: ["test/arbitraries.test.ts"],
  },
  {
    env: { DIRECTORATE_DISPATCH_SHARD: "0/3" },
    files: ["test/dispatch-settlement.property.test.ts"],
  },
  {
    countInTotal: false,
    env: { DIRECTORATE_DISPATCH_SHARD: "1/3" },
    files: ["test/dispatch-settlement.property.test.ts"],
    namePattern: "^generated traces:",
  },
  {
    countInTotal: false,
    env: { DIRECTORATE_DISPATCH_SHARD: "2/3" },
    files: ["test/dispatch-settlement.property.test.ts"],
    namePattern: "^generated traces:",
  },
  {
    files: ["test/plugin-review.test.ts"],
  },
  {
    files: ["test/plugin-core.test.ts"],
  },
  {
    files: ["test/review-refresh-suite.test.ts"],
  },
  {
    files: ["test/review-capture-suite.test.ts"],
  },
  {
    files: ["test/plugin-ship.test.ts"],
  },
  {
    files: [
      "test/ship-handoff.property.test.ts",
      "test/ship-lifecycle.test.ts",
    ],
  },
  {
    files: ["test/contracts.test.ts"],
  },
  {
    files: [
      "test/machine-checks.test.ts",
      "test/inmemory-runtime.test.ts",
      "test/review-services.test.ts",
    ],
  },
  {
    files: [
      "test/pure-seal.test.ts",
      "test/pure-review.test.ts",
      "test/pure-ship.test.ts",
      "test/xstate-effect.test.ts",
      "test/records-store.test.ts",
      "test/records-lease.test.ts",
      "test/git-tools.test.ts",
      "test/surface.test.ts",
      "test/package-contract.test.ts",
      "test/native-compiler-lifecycle.test.ts",
    ],
  },
  {
    files: ["test/plugin-lifecycle.test.ts"],
  },
  {
    files: ["test/dispatch-services.test.ts"],
  },
  {
    env: { DIRECTORATE_BUN_PRELOAD: "1" },
    files: [
      "test/plugin-settings.test.ts",
      "test/harness.test.ts",
      "test/smoke-bun.test.ts",
    ],
    preload: HARNESS_PRELOAD,
  },
];

/** Stateless subprocess-heavy solo files safe for Bun's in-file `--concurrent` execution. */
const concurrentSoloFiles = new Set(["test/reload-overlap.test.ts"]);

/** Heaviest jobs scheduled first (LPT) so long poles overlap cleanly. */
const priorityOrder = new Map(
  [
    "test/arbitraries.test.ts",
    "test/plugin-review.test.ts",
    "test/plugin-core.test.ts",
    "test/contracts.test.ts",
    "test/ship-handoff.property.test.ts",
    "test/review-refresh-suite.test.ts",
    "test/review-capture-suite.test.ts",
    "test/plugin-ship.test.ts",
    "test/pure-seal.test.ts",
    "test/dispatch-settlement.property.test.ts",
    "test/plugin-lifecycle.test.ts",
    "test/dispatch-services.test.ts",
    "test/plugin-settings.test.ts",
    "test/reload-overlap.test.ts",
    "test/pure-platform.test.ts",
  ].map((file, index) => [file, index])
);

const planJobs = (allFiles: readonly string[]): readonly ShardSpec[] => {
  const filesByRoot = Map.groupBy(allFiles, (file) => {
    const [, group, leaf] = file.split("/");

    return file.startsWith("test/") && leaf !== undefined
      ? `test/${group}.test.ts`
      : file;
  });

  const grouped = new Set<string>();
  const jobs: ShardSpec[] = [];

  for (const shard of bunShardGroups) {
    const present = shard.files.flatMap((file) => {
      const selected = filesByRoot.get(file) ?? [];

      for (const entry of selected) {
        grouped.add(entry);
      }

      return selected.includes(file) ? [file] : selected;
    });

    if (present.length > 0) {
      jobs.push({ ...shard, files: present });
    }
  }

  for (const file of allFiles) {
    if (!grouped.has(file)) {
      jobs.push({
        concurrent: concurrentSoloFiles.has(file),
        files: [file],
      });
    }
  }

  return jobs.toSorted(
    (a, b) =>
      (priorityOrder.get(a.files[0] ?? "") ?? Number.MAX_SAFE_INTEGER) -
      (priorityOrder.get(b.files[0] ?? "") ?? Number.MAX_SAFE_INTEGER)
  );
};

interface JobResult {
  readonly code: number;
  readonly label: string;
  readonly stderr: string;
  readonly stdout: string;
}

const runJob = async (
  job: ShardSpec,
  cwd: string,
  baseEnv: Record<string, string | undefined>
): Promise<JobResult> => {
  const proc = Bun.spawn(
    [
      process.execPath,
      "test",
      "--timeout",
      "60000",
      ...(job.preload === undefined ? [] : ["--preload", job.preload]),
      ...(job.concurrent ? ["--concurrent"] : []),
      ...(job.namePattern === undefined ? [] : ["-t", job.namePattern]),
      ...job.files.map((file) => (path.isAbsolute(file) ? file : `./${file}`)),
    ],
    {
      cwd,
      env: job.env === undefined ? baseEnv : { ...baseEnv, ...job.env },
      stderr: "pipe",
      stdin: "ignore",
      stdout: "pipe",
    }
  );

  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);

  return { code, label: job.files.join(", "), stderr, stdout };
};

const pkg = path.resolve(import.meta.dirname, "..");

const suiteFor = (file: string) => {
  switch (file) {
    case "test/contracts.test.ts":
    case "test/reload-overlap.test.ts":
    case "test/package-contract.test.ts":
    case "test/surface.test.ts": {
      return "compatibility";
    }

    case "test/harness.test.ts":
    case "test/native-compiler-lifecycle.test.ts": {
      return "harness";
    }

    default: {
      return "product";
    }
  }
};

const natural = (
  value: string | undefined,
  option: string,
  minimum: number
) => {
  const number = Number(value);

  if (
    value === undefined ||
    !/^\d+$/u.test(value) ||
    !Number.isSafeInteger(number) ||
    number < minimum
  ) {
    throw new Error(`--${option} must be an integer >= ${minimum}`);
  }

  return number;
};

const stressOptions = (args: string[]) => {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    args,
    options: {
      jobs: { type: "string" },
      shard: { type: "string" },
      "stress-seed": { type: "string" },
    },
  });

  return {
    concurrency: natural(values.jobs, "jobs", 1),
    files: positionals,
    seed: natural(values["stress-seed"], "stress-seed", 1),
    shard:
      values.shard === undefined
        ? undefined
        : natural(values.shard, "shard", 0),
  };
};

const replay = (
  { concurrency, files, seed }: ReturnType<typeof stressOptions>,
  shard?: number
) => {
  const args = [
    "bun",
    "test/run.ts",
    "--stress-seed",
    String(seed),
    "--jobs",
    String(concurrency),
    ...(shard === undefined ? [] : ["--shard", String(shard)]),
    ...(files.length === 0
      ? []
      : ["--", ...files.map((file) => Bun.$.escape(file))]),
  ];

  return args.join(" ");
};

const gitPath = await Effect.runPromise(
  testPath.pipe(Effect.scoped, Effect.provide(platform))
);

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: "1",
  PATH: gitPath,
};

const args = process.argv.slice(2);
const [mode, suiteArg] = args;

if (
  mode !== undefined &&
  mode !== "--stress-seed" &&
  mode !== "--suite" &&
  mode !== "--selected"
) {
  const proc = Bun.spawn(
    [process.execPath, "test", "--timeout", "60000", ...args],
    {
      cwd: pkg,
      env,
      stderr: "inherit",
      stdin: "ignore",
      stdout: "inherit",
    }
  );

  process.exitCode = await proc.exited;
} else {
  const suite = mode === "--suite" ? suiteArg : undefined;

  if (
    mode === "--suite" &&
    (args.length !== 2 ||
      (suite !== "product" && suite !== "compatibility" && suite !== "harness"))
  ) {
    throw new Error("--suite requires product, compatibility, or harness");
  }

  const stress = mode === "--stress-seed" ? stressOptions(args) : undefined;
  const selected = mode === "--selected" ? args.slice(1) : stress?.files;

  const allFiles = (
    selected !== undefined && (mode === "--selected" || selected.length > 0)
      ? [...new Set(selected.map((file) => path.normalize(file)))]
      : readdirSync(path.join(pkg, "test"))
          .filter((name) => name.endsWith(".test.ts"))
          .map((name) => `test/${name}`)
          .filter((file) => suite === undefined || suiteFor(file) === suite)
  ).toSorted();

  const jobs = planJobs(allFiles)
    .map((job, index) => ({ index, job }))
    .filter(
      ({ index }) => stress?.shard === undefined || index === stress.shard
    );

  if (jobs.length === 0) {
    throw new Error(`No test jobs selected (shard ${stress?.shard ?? "all"})`);
  }

  const concurrency =
    stress?.concurrency ??
    Math.max(4, Math.min(12, availableParallelism() - 2));

  const jobEnv =
    stress === undefined
      ? env
      : {
          ...env,
          DIRECTORATE_DISPATCH_SEED: String(stress.seed),
          DIRECTORATE_SCHEDULE_SEED: String(stress.seed),
          SHIP_HANDOFF_REPLAY: undefined,
          SHIP_HANDOFF_RUNS: undefined,
          SHIP_HANDOFF_SEED: String(stress.seed),
        };

  const results = await Effect.runPromise(
    scheduleJobs(jobs, concurrency, ({ index, job }) =>
      Effect.promise(async () => ({
        index,
        job,
        result: await runJob(job, pkg, jobEnv),
      }))
    )
  );

  let failedCount = 0;
  let passed = 0;

  for (const { index, job, result: r } of results) {
    const match = /\b(?<n>\d+) pass\b/u.exec(`${r.stdout}\n${r.stderr}`);
    const count = Number(match?.groups?.n ?? 0);

    if (job.countInTotal !== false || stress?.shard !== undefined) {
      passed += count;
    }

    if (r.code !== 0) {
      failedCount += 1;
      console.error(`\n✖ ${r.label} (shard ${index}, bun test exit ${r.code})`);

      if (stress !== undefined) {
        console.error(
          `Replay shard from ${path.basename(pkg)}: ${replay(stress, index)}`
        );
      }

      if (r.stdout !== "") {
        console.error(r.stdout.trimEnd());
      }

      if (r.stderr !== "") {
        console.error(r.stderr.trimEnd());
      }
    }
  }

  if (failedCount > 0) {
    console.error(
      `✖ ${failedCount} of ${jobs.length} Bun test jobs failed (${passed} tests passed)`
    );

    if (stress !== undefined && stress.shard === undefined) {
      console.error(
        `Replay pass from ${path.basename(pkg)}: ${replay(stress)}`
      );
    }

    process.exitCode = 1;
  } else {
    console.log(
      `✔ ${passed} tests passed via bun test across ${new Set(jobs.flatMap(({ job }) => job.files)).size} files (${jobs.length} jobs)`
    );
  }
}
