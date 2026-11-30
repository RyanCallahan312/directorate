// Git.rootOption: none only when git says the directory is outside any repository; other failures still fail.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, test } from "node:test";

import { Cause, Deferred, Effect, Exit, Fiber, Layer, Option } from "effect";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import { TestClock } from "effect/testing";

import { command } from "../src/platform/command.ts";
import {
  GitCommands,
  GitHub,
  gitLayer,
  nodeLayer,
} from "../src/platform/platform.ts";
import { commandFixture } from "./fixtures.ts";
import { runPromise, verifyLogs } from "./logs.ts";

afterEach(verifyLogs);

const { join } = nodePath;

const run = <A, E>(effect: Effect.Effect<A, E, GitCommands>) =>
  runPromise(
    effect.pipe(
      Effect.provide(GitCommands.layer.pipe(Layer.provide(nodeLayer)))
    )
  );

test("rootOption is none outside a repository", async () => {
  const dir = mkdtempSync(join(tmpdir(), "directorate-norepo-"));

  assert.ok(
    Option.isNone(await run(GitCommands.use((git) => git.rootOption(dir))))
  );
});

test("rootOption is the work tree's top from inside it", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "directorate-repo-")));
  execFileSync("git", ["init", "-q", dir]);
  const sub = join(dir, "sub");
  mkdirSync(sub);

  const root = await run(GitCommands.use((git) => git.rootOption(sub)));
  assert.deepEqual(root.pipe(Option.map(nodePath.normalize)), Option.some(dir));
});

test("rootOption fails for anything but a missing repository", async () => {
  const missing = join(tmpdir(), "directorate-missing-dir", "nowhere");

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
      const rootFailure = yield* git.rootOption("/repo").pipe(Effect.flip);
      const accepted = yield* git.run("/repo", ["hash-object"], [0, 128]);

      const refused = yield* git
        .run("/repo", ["hash-object"])
        .pipe(Effect.flip);

      assert.equal(bytes, undefined);
      assert.equal(rootFailure.message, "git rev-parse failed: bad object");
      assert.equal(accepted, "retained\n");
      assert.equal(refused.message, "git hash-object failed: bad object");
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

test("command accepts the exact cap and retains raw stdout and trimmed stderr on nonzero exit", async () => {
  const opts = { maxOutputBytes: 4, timeout: 5000 };

  const node = (code: string) =>
    command(process.execPath, ["-e", code], opts).pipe(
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

  assert.equal(failure.code, 7);
  assert.equal(failure.message, "x");
  assert.deepEqual(failure.stdout, bytes);

  const silent = await runPromise(
    node("process.exitCode=8;").pipe(Effect.flip)
  );

  assert.equal(silent.message, "exited with code 8");
});

const interruptedCommand = (deadline: boolean) =>
  runPromise(
    Effect.gen(function* supervise() {
      const native = yield* ChildProcessSpawner;
      const started = yield* Deferred.make<number>();

      const fiber = yield* command(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        { timeout: 1250 }
      ).pipe(
        Effect.provideService(ChildProcessSpawner, {
          ...native,
          spawn: (request) =>
            native
              .spawn(request)
              .pipe(
                Effect.tap((handle) => Deferred.succeed(started, handle.pid))
              ),
        }),
        Effect.forkChild
      );

      const pid = yield* Deferred.await(started);
      yield* deadline
        ? TestClock.adjust("1250 millis")
        : Fiber.interrupt(fiber);

      const exit = yield* Fiber.await(fiber);

      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      assert.ok(Exit.isFailure(exit));

      return exit.cause;
    }).pipe(Effect.provide([nodeLayer, TestClock.layer()]))
  );

test("command deadline returns the exact typed timeout after cleanup; interruption stays interruption", async () => {
  const failed = Cause.findErrorOption(await interruptedCommand(true));

  assert.ok(Option.isSome(failed));
  assert.equal(failed.value.message, "timed out after 1.25s");
  assert.equal(failed.value.code, undefined);
  assert.equal(failed.value.stdout, undefined);
  const interrupted = await interruptedCommand(false);

  assert.ok(Cause.hasInterruptsOnly(interrupted));
});
