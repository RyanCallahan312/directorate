import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import path from "node:path";

import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  Cause,
  Clock,
  Console,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Path,
  Random,
  Schema,
  Stream,
} from "effect";
import { ChildProcess } from "effect/process";

import { testPath } from "./git-path.ts";

const pkg = path.resolve(import.meta.dirname, "../..");
const root = path.resolve(pkg, "../..");

const mcpWorkspaces = [
  "packages/antigravity-directorate",
  "packages/directorate-mcp",
  "packages/codex-directorate",
  "plugins/claude-directorate",
];

const testEnv = {
  DIRECTORATE_DISPATCH_SEED: undefined,
  DIRECTORATE_DISPATCH_SHARD: undefined,
  DIRECTORATE_NATIVE_GIT: undefined,
  DIRECTORATE_SCHEDULE_SEED: undefined,
  SHIP_HANDOFF_REPLAY: undefined,
  SHIP_HANDOFF_RUNS: undefined,
  SHIP_HANDOFF_SEED: undefined,
};

export const platform = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(Layer.merge(NodeFileSystem.layer, NodePath.layer))
);

export const scheduleJobs = <Job, Result>(
  jobs: readonly Job[],
  concurrency: number,
  run: (job: Job) => Effect.Effect<Result>
) => Effect.forEach(jobs, run, { concurrency });

export interface AllowedSkip {
  readonly files: readonly string[];
  readonly name: string;
}

interface BunJobOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly allowedSkips?: readonly AllowedSkip[];
}

// Bun's JUnit report combines skips, todos and name-filtered cases. Its quiet
// console summary distinguishes them; require both reports to agree.
const bunBanner =
  /^bun test v\d+\.\d+\.\d+(?:-[\da-zA-Z.-]+)?(?:\+[\da-zA-Z.-]+)? \([\da-fA-F]+\)\n/u;

const bunSummary =
  /^\n (?<passed>[1-9]\d*) pass\n(?: (?<skipped>[1-9]\d*) skip\n)?(?: (?<filtered>[1-9]\d*) filtered out\n)? 0 fail\n(?: (?<assertions>[1-9]\d*) expect\(\) calls\n)?Ran (?<ran>\d+) tests? across [1-9]\d* files?\. \[\d+(?:\.\d+)?m?s\]\n/u;

const missingPasses =
  "Bun suite failed, skipped tests, or did not report any passing tests.";

const expectedBunSkips = (
  junit: string,
  skipped: number,
  allowedSkips: readonly AllowedSkip[],
  cwd: string
) => {
  if ([...junit.matchAll(/<skipped \/>/gu)].length !== skipped) {
    return false;
  }

  // Bun attributes imported tests to their entry file and can report cwd-relative paths.
  const skippedCases = junit.matchAll(
    /<testcase name="(?<name>[^"]*)" [^>\r\n]*\bfile="(?<file>[^"]*)"[^>\r\n]*>\n\s*<skipped \/>/gu
  );

  const resolveFile = (file: string) =>
    path.resolve(cwd, file.replaceAll("\\", "/"));

  const matched = new Set<number>();

  for (const { groups } of skippedCases) {
    if (groups?.["file"] === undefined) {
      return false;
    }

    const reportedFile = resolveFile(groups["file"]);

    const index = allowedSkips.findIndex(
      (allowed) =>
        groups["name"] === allowed.name &&
        allowed.files.some((file) => resolveFile(file) === reportedFile)
    );

    if (index === -1 || matched.has(index)) {
      return false;
    }

    matched.add(index);
  }

  return matched.size === skipped;
};

const bunJunitTotals = (
  junit: string
):
  | { assertions: string | undefined; skipped: number; tests: number }
  | undefined => {
  const header = /^<testsuites\b[^\r\n]*>/mu.exec(junit)?.[0] ?? "";
  const attributes = header.matchAll(/\s(?<key>[a-z]+)="(?<value>[^"]*)"/gu);

  const totals = new Map(
    attributes.map(({ groups }) => [groups?.["key"], groups?.["value"]])
  );

  const tests = Number(totals.get("tests"));

  if (
    tests > 0 &&
    totals.get("failures") === "0" &&
    (totals.get("errors") ?? "0") === "0"
  ) {
    return {
      assertions: totals.get("assertions"),
      skipped: Number(totals.get("skipped")),
      tests,
    };
  }

  return undefined;
};

export const validateBunTest = (
  stdout: string,
  stderr: string,
  junit: string,
  nameFiltered: boolean,
  allowedSkips: readonly AllowedSkip[] = [],
  cwd = process.cwd()
) => {
  const totals = bunJunitTotals(junit);

  if (totals === undefined) {
    return { failure: missingPasses, passed: 0 };
  }

  const output = bunSummary.exec(stderr);

  if (bunBanner.exec(stdout)?.[0] !== stdout || output?.[0] !== stderr) {
    return { failure: "Bun emitted unexpected stdout or stderr.", passed: 0 };
  }

  const {
    passed: passes,
    skipped: skips = "0",
    filtered: matches = "0",
    assertions = "0",
    ran: runs,
  } = output.groups ?? {};

  const passed = Number(passes);
  const skipped = Number(skips);
  const filtered = Number(matches);
  const ran = Number(runs);

  // JUnit can't distinguish a name-filtered case from a platform skip.
  const skipsAllowed =
    filtered === 0
      ? expectedBunSkips(junit, skipped, allowedSkips, cwd)
      : skipped === 0 && nameFiltered;

  if (
    !skipsAllowed ||
    ran !== passed + skipped ||
    totals.tests !== ran + filtered ||
    totals.skipped !== skipped + filtered ||
    totals.assertions !== assertions
  ) {
    return { failure: missingPasses, passed: 0 };
  }

  return { failure: undefined, passed };
};

export const runBunTests = async (
  args: readonly string[],
  { cwd = process.cwd(), env = process.env, allowedSkips }: BunJobOptions = {}
) => {
  const scratch = mkdtempSync(path.join(tmpdir(), "directorate-bun-test-"));
  const report = path.join(scratch, "junit.xml");
  const maxBuffer = 256 * 1024;

  try {
    const proc = Bun.spawn(
      [
        process.execPath,
        "test",
        "--only-failures",
        "--reporter=junit",
        `--reporter-outfile=${report}`,
        ...args,
      ],
      {
        cwd,
        env: {
          ...env,
          AGENT: "0",
          FORCE_COLOR: undefined,
          NO_COLOR: "1",
          NODE_TEST_CONTEXT: undefined,
        },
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

    const result = { code, stderr, stdout };

    if (result.code !== 0) {
      return { ...result, failure: `bun test exit ${result.code}`, passed: 0 };
    }

    const size = statSync(report, { throwIfNoEntry: false })?.size ?? 0;

    if (size > maxBuffer) {
      return {
        ...result,
        failure: `Bun JUnit report exceeded ${maxBuffer} bytes.`,
        passed: 0,
      };
    }

    const junit = size > 0 ? readFileSync(report, "utf-8") : "";

    const nameFiltered = args.some((arg) =>
      /^(?:-t|--test-name-pattern)(?:=|$)/u.test(arg)
    );

    return {
      ...result,
      ...validateBunTest(
        result.stdout,
        result.stderr,
        junit,
        nameFiltered,
        allowedSkips,
        cwd
      ),
    };
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
};

class StageError extends Schema.TaggedError<
  StageError,
  { readonly brand: unique symbol }
>()("StageError", {
  message: Schema.String,
}) {}

const CommandSchema = Schema.Struct({
  args: Schema.Array(Schema.String),
  command: Schema.String,
  cwd: Schema.String,
  isolateTemp: Schema.optional(Schema.String),
  nativeGit: Schema.optional(Schema.Boolean),
  quietStderr: Schema.Boolean,
  testBin: Schema.optional(Schema.String),
});

export const execute = Effect.fnUntraced(function* execute(
  input: typeof CommandSchema.Type
) {
  const { command, args, cwd, isolateTemp, nativeGit, quietStderr, testBin } =
    input;

  let isolatedEnv:
    | {
        readonly DIRECTORATE_SETTINGS: undefined;
        readonly DIRECTORATE_STATE_DIR: undefined;
        readonly HOME: string;
        readonly OPENCODE_CONFIG_DIR: undefined;
        readonly TEMP: string;
        readonly TMP: string;
        readonly TMPDIR: string;
        readonly USERPROFILE: string;
        readonly XDG_CONFIG_HOME: string;
        readonly XDG_STATE_HOME: string;
      }
    | undefined;

  if (isolateTemp !== undefined) {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;

    const temp = yield* fs.makeTempDirectoryScoped({
      directory: isolateTemp,
      prefix: "suite-",
    });

    const home = paths.join(temp, "home");
    yield* fs.makeDirectory(home);

    // Git's XDG ignore file is independent of GIT_CONFIG_GLOBAL.
    isolatedEnv = {
      DIRECTORATE_SETTINGS: undefined,
      DIRECTORATE_STATE_DIR: undefined,
      HOME: home,
      OPENCODE_CONFIG_DIR: undefined,
      TEMP: temp,
      TMP: temp,
      TMPDIR: temp,
      USERPROFILE: home,
      XDG_CONFIG_HOME: paths.join(home, ".config"),
      XDG_STATE_HOME: paths.join(home, ".local", "state"),
    };
  }

  const baseEnv = {
    ...testEnv,
    ...isolatedEnv,
    DIRECTORATE_NATIVE_GIT: nativeGit === true ? "1" : undefined,
  };

  const child = yield* ChildProcess.make(command, args, {
    cwd,
    env:
      testBin === undefined
        ? baseEnv
        : {
            ...baseEnv,
            // Fixture commits use their repo's config, never the developer's signer, hooks, or aliases.
            GIT_CONFIG_GLOBAL: devNull,
            GIT_CONFIG_NOSYSTEM: "1",
            PATH: testBin,
          },
    extendEnv: true,
    forceKillAfter: "3 seconds",
    stderr: quietStderr ? "pipe" : "inherit",
    stdin: "ignore",
    stdout: "inherit",
  });

  const [code, stderr] = yield* Effect.all(
    [child.exitCode, child.stderr.pipe(Stream.decodeText(), Stream.mkString)],
    { concurrency: 2 }
  );

  if (stderr !== "") {
    yield* Console.error(stderr.trimEnd());
  }

  if (code !== 0) {
    return yield* new StageError({ message: `exit ${code}` });
  }

  if (stderr !== "") {
    return yield* new StageError({ message: "printed a diagnostic on stderr" });
  }

  return yield* Effect.undefined;
});

const stage = Effect.fnUntraced(function* stage(
  name: string,
  command: typeof CommandSchema.Type
) {
  const started = yield* Clock.monotonicTimeNanos;

  yield* execute(command).pipe(
    Effect.mapError(
      (error) => new StageError({ message: `${name}: ${error.message}` })
    ),
    Effect.scoped,
    Effect.onExit((exit) =>
      Effect.gen(function* reportStage() {
        const elapsed = (yield* Clock.monotonicTimeNanos) - started;
        const status = Exit.isSuccess(exit) ? "passed" : "failed";
        yield* Console.log(
          `${name}: ${(Number(elapsed) / 1e9).toFixed(2)} s (${status})`
        );
      })
    )
  );
});

const bun = (name: string, script: string, cwd = root, quietStderr = true) =>
  stage(name, {
    args: ["run", "--silent", script],
    command: "bun",
    cwd,
    quietStderr,
  });

const scratchRoot = Effect.gen(function* makeScratchRoot() {
  const fs = yield* FileSystem.FileSystem;

  return yield* fs.makeTempDirectoryScoped({
    prefix: "directorate-ci-",
  });
});

const build = Effect.all(
  [
    testPath.pipe(
      Effect.mapError(
        (failure) =>
          new StageError({
            message: `Harness — test PATH: ${failure.message}`,
          })
      )
    ),
    bun("Product — GUI build", "build", pkg),
    scratchRoot.pipe(
      Effect.mapError(
        (failure) =>
          new StageError({
            message: `Harness — CI scratch root: ${failure.message}`,
          })
      )
    ),
  ],
  { concurrency: 3 }
).pipe(Effect.map(([testBin, , scratch]) => ({ scratch, testBin })));

const packageTests = (
  name: string,
  { scratch, testBin }: Effect.Success<typeof build>,
  args: readonly string[],
  nativeGit = false
) =>
  stage(name, {
    args: ["test/run.ts", ...args],
    command: "bun",
    cwd: pkg,
    isolateTemp: scratch,
    nativeGit,
    quietStderr: true,
    testBin,
  });

export const ciPackageSuites = [
  {
    name: "Product — package tests (native Git)",
    nativeGit: true,
    suite: "product",
  },
  {
    name: "Compatibility — stored formats, restart, frozen pack, and recorded host conformance",
    suite: "compatibility",
  },
  { name: "Harness — package fixtures and infrastructure", suite: "harness" },
  { name: "Engineering policy — package tests", suite: "policy" },
] as const;

const all = <R>(
  tasks: readonly Effect.Effect<void, StageError, R>[],
  concurrency: number
) =>
  Effect.validate(tasks, (task) => task, { concurrency, discard: true }).pipe(
    Effect.mapError(
      (errors) =>
        new StageError({
          message: errors.map((error) => error.message).join("\n"),
        })
    )
  );

const ci = all(
  [
    build.pipe(
      Effect.flatMap((config) =>
        all(
          [
            ...ciPackageSuites.map((suite) =>
              packageTests(
                suite.name,
                config,
                ["--suite", suite.suite],
                "nativeGit" in suite && suite.nativeGit
              )
            ),
            stage("Harness — mutation controls", {
              args: ["test/controls/run.ts", "--ci", "--jobs", "12"],
              command: "bun",
              cwd: pkg,
              quietStderr: false,
              testBin: config.testBin,
            }),
          ],
          1
        )
      )
    ),
    all(
      [
        bun("Engineering policy — lint and format", "lint"),
        bun("Harness — tools and policy-rule tests", "test:tools"),
      ],
      1
    ),
    bun("Engineering policy — patched typecheck", "typecheck", pkg),
    // Turbo and Vitest print their summaries on stderr.
    bun("Engineering policy — client boundaries", "boundaries", root, false),
    ...mcpWorkspaces.flatMap((workspace) => {
      const cwd = path.resolve(root, workspace);

      return [
        bun(`Product — ${workspace} tests`, "test", cwd, false),
        bun(`Engineering policy — ${workspace} typecheck`, "typecheck", cwd),
      ];
    }),
    bun("Engineering policy — tools typecheck", "check:tools"),
    bun("Engineering policy — Effect skill", "check:effect-skill", root, false),
  ],
  6
);

const stressConcurrency = [4, 8, 12];

const stress = (firstSeed: number) =>
  build.pipe(
    Effect.flatMap((config) =>
      Effect.forEach(
        stressConcurrency,
        (jobs, index) =>
          packageTests(
            `Stress — pass ${index + 1}/${stressConcurrency.length} (seed ${firstSeed + index}, ${jobs} jobs)`,
            config,
            ["--stress-seed", String(firstSeed + index), "--jobs", String(jobs)]
          ),
        { concurrency: 1, discard: true }
      )
    )
  );

export const run = async (stressOnly: boolean) => {
  const program = (
    stressOnly
      ? Random.nextIntBetween(1, 2 ** 31, { halfOpen: true }).pipe(
          Effect.flatMap(stress)
        )
      : ci
  ).pipe(Effect.scoped, Effect.provide(platform));

  const exit = await Effect.runPromiseExit(program);

  if (Exit.isSuccess(exit)) {
    return 0;
  }

  console.error(Cause.pretty(exit.cause));

  return 1;
};
