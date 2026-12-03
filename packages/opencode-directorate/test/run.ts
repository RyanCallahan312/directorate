// Runs the entire package test suite on `bun test` (sharding pure/non-harness files and isolating stateful/harness
// files), with isolated Git config and resolved macOS Git binary.
import { availableParallelism, devNull } from "node:os";

import {
  Cause,
  Console,
  Effect,
  Exit,
  FileSystem,
  Path,
  Schema,
  Stream,
} from "effect";
import { ChildProcess } from "effect/process";

import { testPath } from "./ci/git-path.ts";
import { platform } from "./ci/run.ts";

/** Safe-to-share non-harness Bun shards (no cross-file `afterEach` or `globalThis` slot conflicts). */
const bunShardGroups: readonly (readonly string[])[] = [
  [
    "test/pure-seal.test.ts",
    "test/pure-review.test.ts",
    "test/pure-ship.test.ts",
    "test/xstate-effect.test.ts",
    "test/records-store.test.ts",
    "test/git-tools.test.ts",
    "test/surface.test.ts",
    "test/smoke-bun.test.ts",
    "test/package-contract.test.ts",
    "test/native-compiler-lifecycle.test.ts",
  ],
  ["test/review-capture-suite.test.ts", "test/review-services.test.ts"],
  ["test/review-refresh-suite.test.ts", "test/dispatch-services.test.ts"],
];

/** Stateless subprocess-heavy solo files safe for Bun's in-file `--concurrent` execution. */
const concurrentSoloFiles = new Set([
  "test/arbitraries.test.ts",
  "test/machines-inventory.test.ts",
  "test/reload-overlap.test.ts",
]);

/** Heaviest isolated Bun files scheduled first (LPT) so long poles overlap cleanly. */
const priorityOrder = new Map(
  [
    "test/arbitraries.test.ts",
    "test/plugin-review.test.ts",
    "test/plugin-core.test.ts",
    "test/dispatch-settlement.property.test.ts",
    "test/contracts.test.ts",
    "test/plugin-ship.test.ts",
    "test/ship-handoff.property.test.ts",
    "test/machines-inventory.test.ts",
    "test/plugin-lifecycle.test.ts",
    "test/reload-overlap.test.ts",
    "test/ship-lifecycle.test.ts",
    "test/machine-checks.test.ts",
    "test/plugin-settings.test.ts",
    "test/harness.test.ts",
    "test/inmemory-runtime.test.ts",
    "test/pure-platform.test.ts",
  ].map((file, index) => [file, index])
);

class SuiteFailure extends Schema.TaggedError<
  SuiteFailure,
  { readonly brand: unique symbol }
>()("SuiteFailure", {
  message: Schema.String,
}) {}

const planJobs = (
  allFiles: readonly string[]
): readonly (readonly string[])[] => {
  const allSet = new Set(allFiles);
  const grouped = new Set<string>();
  const shards: (readonly string[])[] = [];

  for (const shard of bunShardGroups) {
    const present = shard.filter((file) => allSet.has(file));

    if (present.length > 0) {
      for (const file of present) {
        grouped.add(file);
      }

      shards.push(present);
    }
  }

  const solo = allFiles
    .filter((file) => !grouped.has(file))
    .toSorted(
      (a, b) =>
        (priorityOrder.get(a) ?? Number.MAX_SAFE_INTEGER) -
        (priorityOrder.get(b) ?? Number.MAX_SAFE_INTEGER)
    );

  return [
    ...solo.slice(0, 7).map((file) => [file]),
    ...shards,
    ...solo.slice(7).map((file) => [file]),
  ];
};

const runPassthrough = Effect.fnUntraced(function* runPassthrough(
  args: readonly string[],
  cwd: string,
  env: Record<string, string>
) {
  const child = yield* ChildProcess.make(
    "bun",
    ["test", "--timeout", "60000", ...args],
    {
      cwd,
      env,
      extendEnv: true,
      forceKillAfter: "3 seconds",
      stderr: "inherit",
      stdin: "ignore",
      stdout: "inherit",
    }
  );

  const code = yield* child.exitCode;

  if (code !== 0) {
    return yield* new SuiteFailure({ message: `bun test exit ${code}` });
  }
}, Effect.scoped);

const runJob = Effect.fnUntraced(function* runJob(
  files: readonly string[],
  cwd: string,
  env: Record<string, string>
) {
  const concurrent =
    files.length === 1 && concurrentSoloFiles.has(files[0] ?? "");

  const child = yield* ChildProcess.make(
    "bun",
    [
      "test",
      "--timeout",
      "60000",
      ...(concurrent ? ["--concurrent"] : []),
      ...files,
    ],
    {
      cwd,
      env,
      extendEnv: true,
      forceKillAfter: "3 seconds",
      stderr: "pipe",
      stdin: "ignore",
      stdout: "pipe",
    }
  );

  const [code, stdout, stderr] = yield* Effect.all(
    [
      child.exitCode,
      child.stdout.pipe(Stream.decodeText(), Stream.mkString),
      child.stderr.pipe(Stream.decodeText(), Stream.mkString),
    ],
    { concurrency: 3 }
  );

  return {
    code,
    label: files.join(", "),
    stderr,
    stdout,
  };
}, Effect.scoped);

const program = Effect.gen(function* runSuite() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pkg = path.resolve(import.meta.dirname, "..");
  const gitPath = yield* testPath;

  const env = {
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    PATH: gitPath,
  };

  const passthroughArgs = process.argv.slice(2);

  if (passthroughArgs.length > 0) {
    yield* runPassthrough(passthroughArgs, pkg, env);

    return;
  }

  const entries = yield* fs.readDirectory(path.join(pkg, "test"));

  const allFiles = entries
    .filter((name) => name.endsWith(".test.ts"))
    .toSorted()
    .map((name) => `test/${name}`);

  const jobs = planJobs(allFiles);
  const concurrency = Math.max(4, Math.min(8, availableParallelism() - 2));

  const results = yield* Effect.forEach(
    jobs,
    (files) => runJob(files, pkg, env),
    { concurrency }
  );

  let failedCount = 0;
  let passed = 0;

  for (const r of results) {
    const match = /\b(?<n>\d+) pass\b/u.exec(`${r.stdout}\n${r.stderr}`);
    passed += Number(match?.groups?.n ?? 0);

    if (r.code !== 0) {
      failedCount += 1;
      yield* Console.error(`\n✖ ${r.label} (bun test exit ${r.code})`);

      if (r.stdout !== "") {
        yield* Console.error(r.stdout.trimEnd());
      }

      if (r.stderr !== "") {
        yield* Console.error(r.stderr.trimEnd());
      }
    }
  }

  yield* Console.log(
    `✔ ${passed} tests passed via bun test across ${allFiles.length} files (${jobs.length} jobs)`
  );

  if (failedCount > 0) {
    return yield* new SuiteFailure({
      message: `${failedCount} of ${jobs.length} test jobs failed`,
    });
  }
}).pipe(Effect.scoped, Effect.provide(platform));

const controller = new AbortController();
let signalExit: number | undefined;

const interrupt = (signal: NodeJS.Signals) => {
  signalExit ??= signal === "SIGINT" ? 130 : 143;
  controller.abort();
};

process.once("SIGINT", interrupt);

process.once("SIGTERM", interrupt);

try {
  const exit = await Effect.runPromiseExit(program, {
    signal: controller.signal,
  });

  if (Exit.isFailure(exit)) {
    if (signalExit !== undefined && Cause.hasInterruptsOnly(exit.cause)) {
      process.exitCode = signalExit;
    } else {
      const failure = Cause.squash(exit.cause);

      if (!Schema.is(SuiteFailure)(failure)) {
        console.error(Cause.pretty(exit.cause));
      }

      process.exitCode = 1;
    }
  }
} finally {
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
}
