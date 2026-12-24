import { afterEach, test } from "bun:test";
// Git.rootOption: none only when git says the directory is outside any repository; other failures still fail.
import assert from "node:assert/strict";
import nodePath from "node:path";

import {
  Data,
  Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Result,
  Stream,
} from "effect";
import { ChildProcess } from "effect/process";
import type { ExitStatus } from "effect/process/ChildProcessSpawner";
import {
  ChildProcessSpawner,
  ExitCode,
  makeHandle,
} from "effect/process/ChildProcessSpawner";
import { TestClock } from "effect/testing";

import {
  isChildExitFailure,
  runChildCommand,
} from "../../src/platform/command.ts";
import {
  GitCommands,
  GitHistory,
  GitHub,
  gitLayer,
  nodeLayer,
} from "../../src/platform/platform.ts";
import { commandFixture } from "../capture-fixtures.ts";
import { runPromise, verifyLogs } from "../logs.ts";
import { runSync } from "../process.ts";
import { makeTestDir } from "../scratch.ts";

afterEach(verifyLogs);

const join = nodePath.join.bind(nodePath);

const run = async <A, E>(effect: Effect.Effect<A, E, GitCommands>) =>
  await runPromise(
    effect.pipe(
      Effect.provide(GitCommands.layer.pipe(Layer.provide(nodeLayer)))
    )
  );

test("rootOption is none outside a repository", async () => {
  const dir = makeTestDir("directorate-norepo-");

  assert.ok(
    Option.isNone(await run(GitCommands.use((git) => git.rootOption(dir))))
  );
});

test("rootOption is the work tree's top from inside it", async () => {
  const dir = makeTestDir("directorate-repo-", { realPath: true });
  runSync(["git", "init", "-q", dir]);
  const sub = join(dir, "sub");
  await runPromise(
    FileSystem.FileSystem.use((fs) => fs.makeDirectory(sub)).pipe(
      Effect.provide(nodeLayer)
    )
  );

  const root = await run(GitCommands.use((git) => git.rootOption(sub)));
  assert.deepEqual(
    root.pipe(
      Option.map((value: Parameters<typeof nodePath.normalize>[0]) =>
        nodePath.normalize(value)
      )
    ),
    Option.some(dir)
  );
});

test("rootOption fails for anything but a missing repository", async () => {
  const missing = join(makeTestDir("directorate-missing-dir-"), "nowhere");

  const error = await run(
    GitCommands.use((git) => git.rootOption(missing)).pipe(Effect.flip)
  );

  assert.equal(error._tag, "GitFailed");
});

test("git accepts exit 128 by operation without discarding allowed stdout", async () => {
  const fakeGit = gitLayer.pipe(
    Layer.provide(
      commandFixture(
        "git",
        "process.stdout.write('retained\\n');process.stderr.write('  bad object\\n');process.exitCode=128;"
      )
    )
  );

  await runPromise(
    Effect.gen(function* classifications() {
      const git = yield* GitCommands;
      const bytes = yield* git.blob("/repo", "1234567890abcdef", "a");
      const root = yield* git.rootOption("/repo").pipe(Effect.result);
      const accepted = yield* git.run("/repo", ["hash-object"], [0, 128]);

      const strict = yield* git
        .run("/repo", ["hash-object"])
        .pipe(Effect.result);

      assert.equal(bytes, undefined);
      assert.ok(Result.isFailure(root));
      assert.equal(root.failure.message, "git rev-parse failed: bad object");
      assert.equal(accepted, "retained\n");
      assert.ok(Result.isFailure(strict));
      assert.equal(
        strict.failure.message,
        "git hash-object failed: bad object"
      );
    }).pipe(Effect.provide(fakeGit))
  );
});

test("GitHub CLI preserves exact malformed metadata diagnostic", async () => {
  const fakeGit = gitLayer.pipe(
    Layer.provide(
      commandFixture("gh", "process.stdout.write('{\"number\":1}');")
    )
  );

  const refused = await runPromise(
    GitHub.use((git) => git.pr(process.cwd(), "1")).pipe(
      Effect.provide(fakeGit),
      Effect.flip
    )
  );

  assert.equal(refused.message, "Invalid GitHub CLI response.");
});

test("merge-base failures use the caller's labels without substituting an endpoint", async () => {
  const fixture = commandFixture(
    "git",
    "if (process.argv.includes('merge-base')) process.exitCode=1; else process.stdout.write('false\\n');"
  );

  const exit = await runPromise(
    GitHistory.use((git) =>
      git.mergeBase("/repo", "base-oid", "head-oid", {
        base: "release",
        head: "topic",
      })
    ).pipe(Effect.provide(gitLayer.pipe(Layer.provide(fixture))), Effect.result)
  );

  assert.deepEqual(
    Result.isFailure(exit) ? exit.failure.message : exit.success,
    "release and topic share no history (no merge base). Ask the user which base to review against."
  );
});

test("child stdout and stderr drain together with independent caps", async () => {
  await runPromise(
    Effect.gen(function* draining() {
      const native = yield* ChildProcessSpawner;

      const handle = yield* native.spawn(
        ChildProcess.make(process.execPath, ["-e", ""])
      );

      const readingOut = yield* Deferred.make<true>();
      const readingErr = yield* Deferred.make<true>();
      const chunks = Uint8Array.of(1, 2, 3, 4);

      const stdout = Deferred.succeed(readingOut, true).pipe(
        Effect.andThen(Deferred.await(readingErr)),
        Effect.as(chunks),
        Stream.fromEffect
      );

      const stderr = Deferred.succeed(readingErr, true).pipe(
        Effect.andThen(Deferred.await(readingOut)),
        Effect.as(chunks),
        Stream.fromEffect
      );

      const fiber = yield* runChildCommand("fixture", [], {
        maxOutputBytes: 4,
        timeout: Duration.millis(250),
      }).pipe(
        Effect.provideService(ChildProcessSpawner, {
          ...native,
          spawn: () =>
            Effect.succeed(
              makeHandle({
                ...handle,
                exitCode: Effect.succeed(ExitCode(0)),
                exitStatus: Effect.succeed(
                  Data.taggedEnum<ExitStatus>().Exited({ code: ExitCode(0) })
                ),
                stderr,
                stdout,
              })
            ),
        }),
        Effect.forkChild
      );

      yield* TestClock.adjust("250 millis");

      const exit = yield* Fiber.await(fiber);
      assert.ok(
        Exit.isSuccess(exit),
        "both capped pipes must drain before the virtual deadline"
      );
      assert.deepEqual(exit.value, chunks);
    }).pipe(Effect.scoped, Effect.provide([nodeLayer, TestClock.layer()]))
  );
});

test("command accepts the exact cap and retains raw stdout and trimmed stderr on nonzero exit", async () => {
  const opts = { maxOutputBytes: 4, timeout: Duration.seconds(5) };

  const node = (code: string) =>
    runChildCommand(process.execPath, ["-e", code], opts).pipe(
      Effect.provide(nodeLayer)
    );

  const bytes = Uint8Array.of(0, 255, 10, 1);
  const write = "process.stdout.write(Buffer.from([0,255,10,1]));";

  assert.deepEqual(await runPromise(node(write)), bytes);

  const failure = await runPromise(
    node(`${write}process.stderr.write(' x \\n');process.exitCode=7;`).pipe(
      Effect.flip
    )
  );

  assert.ok(isChildExitFailure(failure));
  assert.equal(failure.code, 7);
  assert.equal(failure.message, "x");
  assert.deepEqual(failure.stdout, bytes);

  const silent = await runPromise(
    node("process.exitCode=8;").pipe(Effect.flip)
  );

  assert.equal(silent.message, "exited with code 8");
});

const interruptedCommand = async (deadline: boolean) =>
  await runPromise(
    Effect.gen(function* supervise() {
      const native = yield* ChildProcessSpawner;

      const started =
        yield* Deferred.make<Effect.Success<ReturnType<typeof native.spawn>>>();

      const fiber = yield* runChildCommand(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        { timeout: Duration.millis(1250) }
      ).pipe(
        Effect.provideService(ChildProcessSpawner, {
          ...native,
          spawn: (request) =>
            native
              .spawn(request)
              .pipe(Effect.tap((handle) => Deferred.succeed(started, handle))),
        }),
        Effect.forkChild
      );

      const handle = yield* Deferred.await(started);
      yield* deadline
        ? TestClock.adjust("1250 millis")
        : Fiber.interrupt(fiber);

      const exit = yield* Fiber.await(fiber);

      assert.equal(yield* handle.isRunning, false);
      assert.ok(Exit.isFailure(exit));

      return exit.cause;
    }).pipe(Effect.provide([nodeLayer, TestClock.layer()]))
  );

test("command deadline returns the exact typed timeout after cleanup; interruption stays interruption", async () => {
  const failed = Cause.findErrorOption(await interruptedCommand(true));

  assert.ok(Option.isSome(failed));
  assert.equal(failed.value._tag, "ChildDeadlineExpired");
  assert.equal(failed.value.message, "timed out after 1.25s");
  const interrupted = await interruptedCommand(false);

  assert.ok(Cause.hasInterruptsOnly(interrupted));
});
