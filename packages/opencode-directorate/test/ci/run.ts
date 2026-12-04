import { randomInt } from "node:crypto";
import { devNull } from "node:os";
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
  Schema,
  Stream,
} from "effect";
import { ChildProcess } from "effect/process";

import { testPath } from "./git-path.ts";

const pkg = path.resolve(import.meta.dirname, "../..");
const root = path.resolve(pkg, "../..");

const testEnv = {
  DIRECTORATE_DISPATCH_SEED: undefined,
  DIRECTORATE_DISPATCH_SHARD: undefined,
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
  quietStderr: Schema.Boolean,
  testBin: Schema.optional(Schema.String),
});

export const execute = Effect.fnUntraced(function* execute(
  input: typeof CommandSchema.Type
) {
  const { command, args, cwd, isolateTemp, quietStderr, testBin } = input;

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

    const temp = yield* fs.makeTempDirectoryScoped({
      directory: isolateTemp,
      prefix: "suite-",
    });

    const home = path.join(temp, "home");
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
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_STATE_HOME: path.join(home, ".local", "state"),
    };
  }

  const baseEnv =
    isolatedEnv === undefined ? testEnv : { ...testEnv, ...isolatedEnv };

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
          new StageError({ message: `Harness — test PATH: ${failure.message}` })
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
  args: readonly string[]
) =>
  stage(name, {
    args: ["test/run.ts", ...args],
    command: "bun",
    cwd: pkg,
    isolateTemp: scratch,
    quietStderr: true,
    testBin,
  });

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
            packageTests("Product — package tests", config, [
              "--suite",
              "product",
            ]),
            packageTests(
              "Compatibility — stored formats, overlap, and package contract",
              config,
              ["--suite", "compatibility"]
            ),
            packageTests(
              "Harness — package fixtures and infrastructure",
              config,
              ["--suite", "harness"]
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
    bun("Engineering policy — lint and format", "lint"),
    bun("Engineering policy — patched typecheck", "typecheck", pkg),
    bun("Engineering policy — tools typecheck", "check:tools"),
    bun("Harness — tools, blackbox, and policy-rule tests", "test:tools"),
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
        { discard: true }
      )
    )
  );

export const run = async (stressOnly: boolean) => {
  const program = (stressOnly ? stress(randomInt(1, 2 ** 31)) : ci).pipe(
    Effect.scoped,
    Effect.provide(platform)
  );

  const exit = await Effect.runPromiseExit(program);

  if (Exit.isSuccess(exit)) {
    return 0;
  }

  console.error(Cause.pretty(exit.cause));

  return 1;
};
