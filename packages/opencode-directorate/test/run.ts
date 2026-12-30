// Runs the fast package tests by default (sharding pure, TypeScript-project, and harness files into
// balanced processes), with isolated Git config and resolved macOS Git binary.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import { Effect } from "effect";

import {
  deferredTests,
  needsGuiBuild,
  packageTestFiles,
  splitTestWrapper,
  TEST_TIMEOUT_MS,
} from "./changed.ts";
import { testPath } from "./ci/git-path.ts";
import type { AllowedSkip } from "./ci/run.ts";
import {
  ciPackageSuites,
  platform,
  runBunTests,
  scheduleJobs,
} from "./ci/run.ts";
import { isolatedTestEnv } from "./env.ts";
import { inheritSync, runAsync } from "./process.ts";
import { resolveBunCache } from "./wire/bun-cache.ts";

interface ShardSpec {
  readonly ciOnly?: boolean;
  readonly concurrent?: boolean;
  readonly countInTotal?: boolean;
  readonly env?: Record<string, string>;
  readonly files: readonly string[];
  readonly includeSelectedLeaves?: true;
  readonly namePattern?: string | undefined;
  readonly preload?: string;
}

const HARNESS_PRELOAD = "./test/bun-harness-preload.mjs";

const harnessShard = (...files: string[]): ShardSpec => ({
  env: { DIRECTORATE_BUN_PRELOAD: "1" },
  files,
  preload: HARNESS_PRELOAD,
});

// This wrapper mixes product behavior with checks of implementation policy.
const machineChecks = "test/machine-checks.test.ts";

const machineProductTests = [
  "test/machine-checks/machine-protocol.test.ts",
  "test/machine-checks/machine-routing.test.ts",
];

const machineCheckLeaves = [
  ...machineProductTests,
  "test/machine-checks/machines-matrix.test.ts",
  "test/machine-checks/semantic-policy.test.ts",
];

const machineSuiteLeaves = (directory: string) => {
  const wrapper = path.join(directory, machineChecks);
  let source = readFileSync(wrapper, "utf-8").trimStart();
  const imports: string[] = [];
  const drift = `${machineChecks} must contain only side-effect imports matching machineCheckLeaves`;

  while (source !== "") {
    const comment = /^(?:\/\/[^\r\n\u2028\u2029]*|\/\*[\s\S]*?\*\/)/u.exec(
      source
    );

    const statement =
      comment ??
      /^import\s*(?<quote>["'])(?<specifier>\.\/[^"'\\?#\r\n]+)\k<quote>\s*;/u.exec(
        source
      );

    if (statement === null) {
      throw new Error(
        `${drift}: unexpected code near ${source.split("\n", 1)[0]}`
      );
    }

    const specifier = statement.groups?.["specifier"];

    if (specifier !== undefined) {
      try {
        imports.push(
          path
            .relative(
              directory,
              Bun.resolveSync(specifier, path.dirname(wrapper))
            )
            .replaceAll(path.sep, "/")
        );
      } catch (error) {
        throw new Error(`${drift}: cannot resolve ${specifier}`, {
          cause: error,
        });
      }
    }

    source = source.slice(statement[0].length).trimStart();
  }

  if (
    imports.length !== machineCheckLeaves.length ||
    !machineCheckLeaves.every((leaf) => imports.includes(leaf))
  ) {
    throw new Error(
      `${drift}: found [${imports.join(", ")}], expected [${machineCheckLeaves.join(", ")}]`
    );
  }

  return machineCheckLeaves;
};

const splitSuites = new Set([
  "test/plugin-review.test.ts",
  "test/plugin-core.test.ts",
  "test/review-refresh-suite.test.ts",
  "test/review-capture-suite.test.ts",
]);

const bunShardGroups: readonly ShardSpec[] = [
  {
    files: [
      "test/architecture-graph.test.ts",
      "test/architecture-policy.test.ts",
    ],
  },
  {
    concurrent: true,
    env: {
      DIRECTORATE_SHARED_TS_PROJECT: "1",
    },
    files: [
      "test/arbitraries-inventory.test.ts",
      "test/machines-inventory.test.ts",
    ],
  },
  {
    files: [
      "test/arbitraries.test.ts",
      "test/pure-platform.test.ts",
      "test/pure-seal.test.ts",
      "test/pure-review.test.ts",
      "test/xstate-effect.test.ts",
      "test/records-store.test.ts",
      "test/records-lease.test.ts",
      "test/inmemory-runtime.test.ts",
      "test/review-services.test.ts",
      "test/plugin-core/chaos.test.ts",
      "test/dispatch-services.test.ts",
    ],
    includeSelectedLeaves: true,
  },
  {
    env: { DIRECTORATE_DISPATCH_SHARD: "0/3" },
    files: ["test/dispatch-settlement.property.test.ts", machineChecks],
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
    files: ["test/review-refresh-suite/review-targets.test.ts"],
  },
  {
    files: [
      "test/review-capture-suite/review-render.test.ts",
      "test/review-capture-suite/review-capture.test.ts",
      "test/git-tools.test.ts",
    ],
    includeSelectedLeaves: true,
  },
  // Harness files share the host world and warning checks. Run serially, with
  // the preload registering cleanup for every file in each multi-file shard.
  harnessShard(
    "test/plugin-review/recovery.test.ts",
    "test/plugin-review/session.test.ts",
    "test/plugin-settings.test.ts",
    "test/smoke-bun.test.ts"
  ),
  harnessShard(
    "test/plugin-review/core.test.ts",
    "test/plugin-review/children.test.ts",
    "test/plugin-core/binding.test.ts",
    "test/plugin-core/hook-bounds.test.ts",
    "test/plugin-core/intent-brief.test.ts",
    "test/plugin-core/intent-gate.test.ts"
  ),
  harnessShard(
    "test/plugin-core/plugin-setup.test.ts",
    "test/review-capture-suite/review-recheck.test.ts"
  ),
  { files: ["test/restart-upgrade.test.ts"] },
  { files: ["test/wire-compatibility.test.ts"] },
  // These suites register teardown in file-local order.
  { files: ["test/ship-lifecycle.test.ts"] },
  { files: ["test/plugin-lifecycle.test.ts"] },
  {
    files: ["test/harness-inspection.test.ts", "test/worker-lifecycle.test.ts"],
  },
  {
    files: [
      "test/harness.test.ts",
      "test/native-compiler-lifecycle.test.ts",
      "test/changed.test.ts",
      "test/host-tool-context.test.ts",
      "test/contracts.test.ts",
      "test/surface.test.ts",
      "test/package-contract.test.ts",
    ],
  },
];

/** Heaviest jobs scheduled first (LPT) so long poles overlap cleanly. */
const priorityOrder = new Map(
  [
    "test/plugin-review/core.test.ts",
    "test/arbitraries.test.ts",
    "test/review-refresh-suite/review-targets.test.ts",
    "test/review-capture-suite/review-render.test.ts",
    "test/plugin-review/recovery.test.ts",
    "test/review-refresh-suite/review-refresh.test.ts",
    "test/plugin-review/session.test.ts",
    "test/plugin-core/plugin-setup.test.ts",
    "test/plugin-core/binding.test.ts",
    "test/dispatch-settlement.property.test.ts",
    "test/ship-handoff.property.test.ts",
    "test/review-capture-suite/review-capture.test.ts",
    "test/plugin-ship/core.test.ts",
    "test/harness.test.ts",
    "test/pure-seal.test.ts",
    machineChecks,
    "test/plugin-lifecycle.test.ts",
    "test/restart-upgrade.test.ts",
    "test/ship-lifecycle.test.ts",
    "test/contracts.test.ts",
    "test/plugin-ship/reload.test.ts",
  ].map((file, index) => [file, index])
);

const planJobs = (
  allFiles: readonly string[],
  splitWrappers: ReadonlyMap<string, readonly string[]>,
  isolated: boolean,
  includeCiOnly: boolean
): readonly ShardSpec[] => {
  const expanded = new Set(
    allFiles.flatMap((file) => splitWrappers.get(file) ?? [file])
  );

  const grouped = new Set<string>();
  const jobs: ShardSpec[] = [];

  for (const shard of bunShardGroups) {
    const ciOnly = shard.files.every((file) => deferredTests.has(file));

    const present = shard.files.flatMap((file) => {
      if (expanded.has(file)) {
        return [file];
      }

      if (!isolated && shard.includeSelectedLeaves) {
        const directory = file.slice(0, -".test.ts".length);

        // The wrapper's slot preserves ordering relative to other suites, some
        // of which install process-wide state for the first time.
        return allFiles.filter((entry) => entry.startsWith(`${directory}/`));
      }

      return [];
    });

    for (const file of present) {
      grouped.add(file);
    }

    if (!includeCiOnly && ciOnly) {
      continue;
    }

    if (isolated) {
      jobs.push(
        ...present.map((file) =>
          shard.preload === undefined
            ? { ...shard, files: [file] }
            : { files: [file] }
        )
      );
    } else if (present.length > 0) {
      jobs.push(
        ciOnly
          ? { ...shard, ciOnly, files: present }
          : { ...shard, files: present }
      );
    }
  }

  for (const file of expanded) {
    if (!grouped.has(file)) {
      if (deferredTests.has(file)) {
        if (includeCiOnly) {
          jobs.push({ ciOnly: true, files: [file] });
        }
      } else {
        jobs.push({ files: [file] });
      }
    }
  }

  return jobs.toSorted(
    (a, b) =>
      (priorityOrder.get(a.files[0] ?? "") ?? Number.MAX_SAFE_INTEGER) -
      (priorityOrder.get(b.files[0] ?? "") ?? Number.MAX_SAFE_INTEGER)
  );
};

const runJob = async (
  job: ShardSpec,
  cwd: string,
  baseEnv: Record<string, string | undefined>
) => {
  const preloadArgs =
    job.preload === undefined ? [] : ["--preload", job.preload];

  const concurrencyArgs = job.concurrent === true ? ["--concurrent"] : [];

  const filterArgs =
    job.namePattern === undefined ? [] : ["-t", job.namePattern];

  return await runBunTests(
    [
      "--timeout",
      String(TEST_TIMEOUT_MS),
      ...preloadArgs,
      ...concurrencyArgs,
      ...filterArgs,
      ...job.files.map((file) => (path.isAbsolute(file) ? file : `./${file}`)),
    ],
    {
      allowedSkips,
      cwd,
      env: job.env === undefined ? baseEnv : { ...baseEnv, ...job.env },
    }
  );
};

const pkg = path.resolve(import.meta.dirname, "..");

const allowedSkips: AllowedSkip[] = [];

if (process.platform === "win32" || process.getuid?.() === 0) {
  allowedSkips.push({
    files: ["test/git-tools.test.ts", "test/git-tools/seal-fixes.test.ts"],
    name: "an installed dependency that cannot be read fails as unreadable, not as missing or rejected",
  });
}

if (process.platform === "win32") {
  allowedSkips.push(
    {
      files: ["test/records-lease.test.ts"],
      name: "a real holder process refuses this one while alive or stopped, and its death frees the lease at once",
    },
    {
      files: ["test/worker-lifecycle.test.ts"],
      name: "owned children report readiness and drain both pipes through cooperative shutdown",
    },
    {
      files: ["test/worker-lifecycle.test.ts"],
      name: "owned child teardown escalates when the child ignores its stop request",
    }
  );
}

const suiteNames = ciPackageSuites.map(({ suite }) => suite);

const suiteFor = (file: string): (typeof suiteNames)[number] => {
  switch (file) {
    case "test/contracts.test.ts":
    case "test/wire-compatibility.test.ts":
    case "test/host-tool-context.test.ts":
    case "test/restart-upgrade.test.ts":
    case "test/package-contract.test.ts":
    case "test/surface.test.ts": {
      return "compatibility";
    }

    case "test/changed.test.ts":
    case "test/harness-inspection.test.ts":
    case "test/harness.test.ts":
    case "test/native-compiler-lifecycle.test.ts":
    case "test/worker-lifecycle.test.ts": {
      return "harness";
    }

    case "test/arbitraries.test.ts":
    case "test/architecture-graph.test.ts":
    case "test/architecture-policy.test.ts":
    case "test/arbitraries-inventory.test.ts":
    case "test/machine-checks/machines-matrix.test.ts":
    case "test/machine-checks/semantic-policy.test.ts":
    case "test/machines-inventory.test.ts":
    case "test/xstate-effect.test.ts": {
      return "policy";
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
  const shardItems = shard === undefined ? [] : ["--shard", String(shard)];

  const filesItems =
    files.length === 0
      ? []
      : ["--", ...files.map((file) => Bun.$.escape(file))];

  const args = [
    "bun",
    "test/run.ts",
    "--stress-seed",
    String(seed),
    "--jobs",
    String(concurrency),
    ...shardItems,
    ...filesItems,
  ];

  return args.join(" ");
};

const runUnsharded = async (
  fileOnly: boolean,
  args: string[],
  env: Record<string, string | undefined>
) => {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    args,
    options: {
      "only-failures": { type: "boolean" },
      "test-name-pattern": { short: "t", type: "string" },
    },
  });

  const files = positionals.map((file) =>
    path.normalize(file).replaceAll(path.sep, "/")
  );

  const [file] = files;
  const namePattern = values["test-name-pattern"];

  if (
    files.length > 1 ||
    (file === undefined && (fileOnly || namePattern === undefined))
  ) {
    throw new Error('Pass one test file, optionally with -t "<title>".');
  }

  if (
    file !== undefined &&
    !(await Bun.file(path.resolve(pkg, file)).exists())
  ) {
    throw new Error(`Test file does not exist: ${file}`);
  }

  // A direct `-t` invocation without a path searches the package entry points.
  const selected = file === undefined ? packageTestFiles(pkg) : files;

  if (selected.length === 0) {
    throw new Error("No package test files found.");
  }

  const relative = selected.map((entry) =>
    path.isAbsolute(entry)
      ? path.relative(pkg, entry).replaceAll(path.sep, "/")
      : entry
  );

  const shard = bunShardGroups.find(
    (entry) =>
      entry.preload !== undefined &&
      selected.length === 1 &&
      relative.some((target) => entry.files.includes(target))
  );

  console.log(
    `Partial package test run: ${file ?? "package entry points"}${namePattern === undefined ? "" : ` (-t ${JSON.stringify(namePattern)})`}`
  );

  if (needsGuiBuild(new Set(), relative)) {
    const build = inheritSync([process.execPath, "run", "--silent", "build"], {
      cwd: pkg,
      env,
    });

    if (build !== 0) {
      process.exitCode = build;

      return;
    }
  }

  const job = { ...shard, files: selected, namePattern };
  const result = await runJob(job, pkg, env);
  reportResults([{ index: 0, job, result }], undefined);
};

export const planRun = (args: string[]) => {
  const [mode, suiteArg] = args;
  const suite = mode === "--suite" ? suiteArg : undefined;

  if (
    mode === "--suite" &&
    (args.length !== 2 || !suiteNames.some((name) => name === suite))
  ) {
    throw new Error(`--suite requires one of: ${suiteNames.join(", ")}`);
  }

  const stress = mode === "--stress-seed" ? stressOptions(args) : undefined;
  const selecting = mode === "--selected";
  const selected = selecting ? args.slice(1) : stress?.files;

  const splitWrappers = new Map<string, readonly string[]>();

  const allFiles = (
    selected !== undefined && (selecting || selected.length > 0)
      ? [
          ...new Set(
            selected.map((file) =>
              path.normalize(file).replaceAll(path.sep, "/")
            )
          ),
        ]
      : packageTestFiles(pkg)
          .flatMap((file) => {
            if (suite !== undefined && file === machineChecks) {
              const leaves = machineSuiteLeaves(pkg);
              splitWrappers.set(file, leaves);

              return leaves;
            }

            return [file];
          })
          .filter((file) => suite === undefined || suiteFor(file) === suite)
  ).toSorted();

  for (const file of allFiles) {
    if (splitSuites.has(file)) {
      const children = splitTestWrapper(file);

      if (children.length > 0) {
        splitWrappers.set(file, children);
      }
    }
  }

  const jobs = planJobs(
    allFiles,
    splitWrappers,
    stress !== undefined && selected !== undefined && selected.length > 0,
    mode !== undefined
  )
    .map((job, index) => ({ index, job }))
    .filter(
      ({ index }) => stress?.shard === undefined || index === stress.shard
    );

  if (jobs.length === 0) {
    throw new Error(`No test jobs selected (shard ${stress?.shard ?? "all"})`);
  }

  return { files: allFiles, jobs, splitWrappers, stress };
};

const runShards = async (
  args: string[],
  env: Record<string, string | undefined>
) => {
  const { jobs, stress } = planRun(args);
  const [mode, suite] = args;

  if (mode === undefined) {
    console.log(
      "Fast package tests. Deferred: compatibility (cross-release wire and restart upgrade), policy (compiler checks)."
    );
  } else if (mode === "--all") {
    console.log(
      "Complete package tests, including deferred compatibility and policy checks."
    );
  } else if (mode === "--suite") {
    console.log(`Package test suite: ${suite}.`);
  }

  if (mode === undefined || mode === "--all") {
    console.log(
      "Separate checks: tools tests, mutation controls, release qualification, and stress."
    );
  }

  const concurrency =
    stress?.concurrency ?? Math.min(availableParallelism(), 8);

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

  reportResults(results, stress);
};

const reportResults = (
  results: readonly {
    index: number;
    job: ShardSpec;
    result: Awaited<ReturnType<typeof runJob>>;
  }[],
  stress: ReturnType<typeof stressOptions> | undefined
) => {
  let failedCount = 0;
  let passed = 0;

  for (const { index, job, result: r } of results) {
    if (job.countInTotal !== false || stress?.shard !== undefined) {
      passed += r.passed;
    }

    if (r.failure !== undefined) {
      failedCount += 1;
      console.error(
        `\n✖ ${job.files.join(", ")} (shard ${index}): ${r.failure}`
      );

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
      `✖ ${failedCount} of ${results.length} Bun test jobs failed (${passed} tests passed)`
    );

    if (stress !== undefined && stress.shard === undefined) {
      console.error(
        `Replay pass from ${path.basename(pkg)}: ${replay(stress)}`
      );
    }

    process.exitCode = 1;
  } else {
    console.log(
      `✔ ${passed} tests passed via bun test across ${new Set(results.flatMap(({ job }) => job.files)).size} files (${results.length} jobs)`
    );
  }
};

if (import.meta.main) {
  const gitPath = await Effect.runPromise(
    testPath.pipe(Effect.scoped, Effect.provide(platform))
  );

  const runCache = mkdtempSync(path.join(tmpdir(), "directorate-run-cache-"));

  try {
    const gitCache = path.join(runCache, "git-cache");
    const templateCache = path.join(runCache, "tpl-cache");

    mkdirSync(gitCache);
    mkdirSync(templateCache);

    const passthrough = [
      "AGENT",
      "BUN_INSTALL_CACHE_DIR",
      "CI",
      "DIRECTORATE_DISPATCH_SEED",
      "DIRECTORATE_DISPATCH_SHARD",
      "DIRECTORATE_NATIVE_GIT",
      "DIRECTORATE_REAL_OPENCODE",
      "DIRECTORATE_SCHEDULE_SEED",
      "GOMAXPROCS",
      "SHIP_HANDOFF_REPLAY",
      "SHIP_HANDOFF_RUNS",
      "SHIP_HANDOFF_SEED",
    ] as const;

    const repoRoot = path.resolve(pkg, "..", "..");

    const inRepo = await Bun.file(
      path.join(repoRoot, "oxlint.config.ts")
    ).exists();

    const bunCache =
      process.env["BUN_INSTALL_CACHE_DIR"] ??
      (inRepo ? resolveBunCache(pkg) : undefined);

    const env = isolatedTestEnv(runCache, {
      overrides: {
        ...Object.fromEntries(
          passthrough.flatMap((key) => {
            const value = process.env[key];

            return value === undefined ? [] : [[key, value] as const];
          })
        ),
        BUN_INSTALL_CACHE_DIR: bunCache,
        DIRECTORATE_GIT_CACHE_DIR: gitCache,
        DIRECTORATE_TEMPLATE_CACHE_DIR: templateCache,
        PATH: gitPath,
      },
    });

    mkdirSync(env.HOME, { recursive: true });

    if (inRepo) {
      await runAsync([process.execPath, "tools/process-safety.ts"], {
        cwd: repoRoot,
        timeout: 15_000,
      });
    }

    const args = process.argv.slice(2);
    const [mode] = args;

    if (mode === "--all" && args.length !== 1) {
      throw new Error(
        "--all does not accept file or name filters; use test:file for a partial run."
      );
    }

    const sharded =
      mode === undefined ||
      ["--all", "--stress-seed", "--suite", "--selected"].includes(mode);

    await (sharded
      ? runShards(args, env)
      : runUnsharded(
          mode === "--file",
          mode === "--file" ? args.slice(1) : args,
          env
        ));
  } finally {
    rmSync(runCache, { force: true, recursive: true });
  }
}
