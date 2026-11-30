// Git.rootOption: none only when git says the directory is outside any repository; other failures still fail.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, test } from "node:test";

import {
  Arbitrary,
  Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Result,
  Schema,
  Stream,
} from "effect";
import { ChildProcess } from "effect/process";
import {
  ChildProcessSpawner,
  ExitCode,
  makeHandle,
} from "effect/process/ChildProcessSpawner";
import { TestClock } from "effect/testing";

import {
  command,
  isChildExitFailure,
  isChildStdoutOverflow,
  runChildCommand,
} from "../src/platform/command.ts";
import { Git, nodeLayer } from "../src/platform/platform.ts";
import { runPromise, verifyLogs } from "./logs.ts";
import { check } from "./property.ts";

afterEach(verifyLogs);

const { join } = nodePath;

const run = <A, E>(effect: Effect.Effect<A, E, Git>) =>
  runPromise(
    effect.pipe(Effect.provide(Git.layer.pipe(Layer.provide(nodeLayer))))
  );

test("rootOption is none outside a repository", async () => {
  const dir = mkdtempSync(join(tmpdir(), "directorate-norepo-"));

  assert.ok(Option.isNone(await run(Git.use((git) => git.rootOption(dir)))));
});

test("rootOption is the work tree's top from inside it", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "directorate-repo-")));
  execFileSync("git", ["init", "-q", dir]);
  const sub = join(dir, "sub");
  mkdirSync(sub);

  const root = await run(Git.use((git) => git.rootOption(sub)));
  assert.deepEqual(root.pipe(Option.map(nodePath.normalize)), Option.some(dir));
});

test("rootOption fails for anything but a missing repository", async () => {
  const missing = join(tmpdir(), "directorate-missing-dir", "nowhere");

  const error = await run(
    Git.use((git) => git.rootOption(missing)).pipe(Effect.flip)
  );

  assert.equal(error._tag, "GitFailed");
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

const sampleChild = Arbitrary.schema(
  Schema.Struct({
    code: Schema.Literals([0, 1, 7, 128]),
    maxOutputBytes: Schema.Literals([2, 4, 8]),
    stderr: Schema.Literals(["", " x\n", "longer!", "    "]),
    stdout: Schema.Literals(["", "abcd", "a", "ab", "ÿ"]),
  })
);

test("temporary equivalence: typed child failures and legacy runner agree on 10000 bounded responses", () =>
  runPromise(
    Effect.gen(function* compareCommands() {
      const native = yield* ChildProcessSpawner;

      const handle = yield* native.spawn(
        ChildProcess.make(process.execPath, ["-e", ""])
      );

      const encoder = new TextEncoder();

      return yield* check(
        sampleChild,
        ({ code, maxOutputBytes, stderr, stdout }) =>
          Effect.gen(function* compare() {
            const out = encoder.encode(stdout);
            const err = encoder.encode(stderr);

            const fake = {
              ...native,
              spawn: () =>
                Effect.succeed(
                  makeHandle({
                    ...handle,
                    exitCode: Effect.succeed(ExitCode(code)),
                    stderr: Stream.make(
                      out.length > maxOutputBytes ? new Uint8Array(0) : err
                    ),
                    stdout: Stream.make(out),
                  })
                ),
            };

            const provide = Effect.provideService(ChildProcessSpawner, fake);

            const old = yield* command("ignored", [], {
              maxOutputBytes,
              timeout: 1000,
            }).pipe(provide, Effect.result);

            const next = yield* runChildCommand("ignored", [], {
              maxOutputBytes,
              timeout: Duration.seconds(1),
            }).pipe(provide, Effect.result);

            if (Result.isSuccess(old)) {
              assert.deepEqual(Result.getOrThrow(next), old.success);
            } else {
              assert.ok(Result.isFailure(next));
              assert.equal(next.failure.message, old.failure.message);
              assert.equal(
                isChildStdoutOverflow(next.failure),
                old.failure.stdoutExceeded
              );
              assert.equal(
                isChildExitFailure(next.failure),
                old.failure.stdout !== undefined
              );

              if (isChildExitFailure(next.failure)) {
                assert.equal(next.failure.code, old.failure.code);
                assert.deepEqual(next.failure.stdout, old.failure.stdout);
              }
            }

            return true;
          }),
        { runs: 10_000, seed: 20_261_130 }
      );
    }).pipe(Effect.asVoid, Effect.scoped, Effect.provide(nodeLayer))
  ));
