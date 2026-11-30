import { devNull, homedir } from "node:os";
import path from "node:path";

import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  Cause,
  Clock,
  Config,
  Console,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Schema,
  Stream,
} from "effect";
import { ChildProcess } from "effect/process";

import { dispatchPairMarker } from "./dispatch.ts";
import { testPath } from "./git-path.ts";

const pkg = path.resolve(import.meta.dirname, "../..");
const root = path.resolve(pkg, "../..");
const atlas = path.join(pkg, "src", "statecharts");
const reporter = path.join(root, "tools", "ci-reporter.ts");
const normalWorkers = 10;

const testEnv = {
  DIRECTORATE_OVERLAP_REFERENCE: undefined,
  DIRECTORATE_SCHEDULE_SEED: undefined,
  NODE_DISABLE_COMPILE_CACHE: undefined,
  NODE_OPTIONS: undefined,
  NODE_TEST_CONTEXT: undefined,
  ORACLE_ENTRY: undefined,
  SHIP_HANDOFF_REPLAY: undefined,
  SHIP_HANDOFF_RUNS: undefined,
  SHIP_HANDOFF_SEED: undefined,
};

export const platform = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(Layer.merge(NodeFileSystem.layer, NodePath.layer))
);

class StageError extends Schema.TaggedError<
  StageError,
  { readonly brand: unique symbol }
>()("StageError", {
  message: Schema.String,
}) {}

const CommandSchema = Schema.Struct({
  args: Schema.Array(Schema.String),
  bytecode: Schema.optional(Schema.String),
  command: Schema.String,
  cwd: Schema.String,
  quietStderr: Schema.Boolean,
  testBin: Schema.optional(Schema.String),
});

export const execute = Effect.fnUntraced(function* execute(
  input: typeof CommandSchema.Type
) {
  const { command, args, bytecode, cwd, quietStderr, testBin } = input;
  const env = { ...testEnv, NODE_COMPILE_CACHE: bytecode };

  if (bytecode !== undefined) {
    const fs = yield* FileSystem.FileSystem;

    const temp = yield* fs.makeTempDirectoryScoped({
      directory: bytecode,
      prefix: "suite-",
    });

    const home = path.join(temp, "home");
    yield* fs.makeDirectory(home);

    // Git's XDG ignore file is independent of GIT_CONFIG_GLOBAL.
    Object.assign(env, {
      DIRECTORATE_SETTINGS: undefined,
      DIRECTORATE_STATE_DIR: undefined,
      HOME: home,
      OPENCODE_CONFIG_DIR: undefined,
      TEMP: temp,
      TMP: temp,
      TMPDIR: temp,
      USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_STATE_HOME: path.join(home, ".local", "state"),
    });
  }

  const child = yield* ChildProcess.make(command, args, {
    cwd,
    env:
      testBin === undefined
        ? env
        : {
            ...env,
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

export const nodeTests = (
  concurrency: number,
  cwd: string,
  globs: readonly string[]
) => ({
  args: [
    "--test",
    "--test-timeout=60000",
    `--test-concurrency=${concurrency}`,
    `--test-reporter=${reporter}`,
    ...globs,
  ],
  command: "node",
  cwd,
  quietStderr: true,
});

const bytecodeCache = Effect.gen(function* makeBytecodeCache() {
  const fs = yield* FileSystem.FileSystem;

  const dir = yield* fs.makeTempDirectoryScoped({
    prefix: "directorate-ci-bytecode-",
  });

  yield* fs.writeFileString(path.join(dir, dispatchPairMarker), "");

  return dir;
});

const build = Effect.all(
  [
    testPath.pipe(
      Effect.mapError(
        (failure) =>
          new StageError({ message: `Test PATH: ${failure.message}` })
      )
    ),
    bun("GUI build", "build", pkg),
    bytecodeCache.pipe(
      Effect.mapError(
        (failure) =>
          new StageError({ message: `Node bytecode cache: ${failure.message}` })
      )
    ),
  ],
  { concurrency: 3 }
).pipe(Effect.map(([testBin, , bytecode]) => ({ bytecode, testBin })));

const packageTests = (
  name: string,
  workers: number,
  { bytecode, testBin }: Effect.Success<typeof build>
) => {
  const command = nodeTests(workers, pkg, ["test/*.test.ts"]);

  return stage(`${name} (${workers} workers)`, {
    ...command,
    args: [
      "--v8-pool-size=1",
      `--env-file=${path.join(bytecode, dispatchPairMarker)}`,
      ...command.args,
    ],
    bytecode,
    testBin,
  });
};

const charts = Effect.gen(function* checkAtlas() {
  const home = homedir();

  const renderer = yield* Config.String("DIRECTORATE_STATELY_CHECK").pipe(
    Config.withDefault(
      path.join(
        home,
        ".agents",
        "skills",
        "stately",
        "scripts",
        "stately-check"
      )
    )
  );

  const explain = yield* Config.String("DIRECTORATE_EXPLAIN_DOMAIN").pipe(
    Config.withDefault(
      path.join(home, ".config", "opencode", "skills", "explain-domain")
    )
  );

  const lane = yield* Config.String("SEM_LANE").pipe(Config.withDefault(""));

  yield* stage("Statechart atlas", {
    args: [
      "build.py",
      renderer,
      explain,
      lane === "1" ? "--validate" : "--check",
    ],
    command: "python3",
    cwd: atlas,
    quietStderr: true,
  });
});

const all = <R>(
  tasks: readonly Effect.Effect<void, StageError | Config.ConfigError, R>[],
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
            packageTests("Package tests", normalWorkers, config),
            stage("Mutation controls", {
              args: ["test/controls/run.ts", "--ci", "--jobs", "12"],
              command: "node",
              cwd: pkg,
              quietStderr: false,
              testBin: config.testBin,
            }),
          ],
          2
        )
      )
    ),
    bun("Lint and format", "lint"),
    bun("Patched typecheck", "typecheck", pkg),
    bun("Refactor tools typecheck", "check:refactor"),
    stage(
      "Oxlint rules and CI harness tests",
      nodeTests(2, root, [
        "tools/oxlint/directorate/**/*.test.ts",
        "tools/refactor/**/*.test.ts",
        "tools/*.test.ts",
        "packages/opencode-directorate/test/blackbox/*.test.ts",
        "packages/opencode-directorate/test/ci/*.test.ts",
        "packages/opencode-directorate/test/controls/*.test.ts",
      ])
    ),
    bun("Effect skill", "check:effect-skill", root, false),
    charts,
  ],
  6
);

const oracle = stage("Differential oracle", {
  args: ["tools/oracle.ts", "--ci"],
  command: "node",
  cwd: root,
  quietStderr: true,
});

const stress = build.pipe(
  Effect.flatMap((config) =>
    Effect.forEach(
      [
        normalWorkers,
        normalWorkers,
        normalWorkers,
        normalWorkers,
        normalWorkers,
        18,
        18,
      ],
      (workers, index) =>
        packageTests(`Stress pass ${index + 1}/7`, workers, config),
      { discard: true }
    )
  )
);

export const run = async (stressOnly: boolean) => {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  try {
    const program = (stressOnly ? stress : all([oracle, ci], 1)).pipe(
      Effect.scoped,
      Effect.provide(platform)
    );

    const exit = await Effect.runPromiseExit(program, {
      signal: controller.signal,
    });

    if (Exit.isSuccess(exit)) {
      return 0;
    }

    if (Cause.hasInterruptsOnly(exit.cause)) {
      return 130;
    }

    console.error(Cause.pretty(exit.cause));

    return 1;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
};
