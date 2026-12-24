import { test } from "bun:test";
import assert from "node:assert/strict";

import { Clock, Context, Effect, FileSystem, Layer, Stream } from "effect";
import { ChildProcess } from "effect/process";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

import {
  GitCommands,
  GitHub,
  gitLayer,
  nodeLayer,
  Worktree,
} from "../../src/platform/platform.ts";
import { runPromise } from "../logs.ts";

const clockAt = (millis: number): Clock.Clock => {
  const nanos = BigInt(millis) * 1_000_000n;
  const live = Clock.Clock.defaultValue();

  return {
    currentTimeMillis: Effect.succeed(millis),
    currentTimeMillisUnsafe: () => millis,
    currentTimeNanos: Effect.succeed(nanos),
    currentTimeNanosUnsafe: () => nanos,
    monotonicTimeNanos: live.monotonicTimeNanos,
    monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
    sleep: (duration) => live.sleep(duration),
  };
};

const builtAt = <S, E, R>(layer: Layer.Layer<S, E, R>) =>
  Layer.build(layer).pipe(Effect.provideService(Clock.Clock, clockAt(100)));

const invokeAt = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provideService(Clock.Clock, clockAt(200)));

test("GitHub runs its build-time spawner with the invocation clock", async () => {
  await runPromise(
    Effect.gen(function* githubContext() {
      const native = yield* ChildProcessSpawner;
      const calls: [string, number][] = [];

      const meta = {
        baseRefName: "main",
        baseRefOid: "base",
        headRefName: "branch",
        headRefOid: "head",
        number: 1,
        title: "Review",
        url: "https://example.com/pull/1",
      };

      const spawner = {
        ...native,
        spawn: (command: ChildProcess.Command) =>
          Effect.gen(function* spawn() {
            assert.ok(ChildProcess.isStandardCommand(command));
            calls.push([command.command, yield* Clock.currentTimeMillis]);

            const child = yield* native.spawn(
              ChildProcess.make(process.execPath, ["-e", ""])
            );

            return {
              ...child,
              stdout: Stream.make(
                new TextEncoder().encode(JSON.stringify(meta))
              ),
            };
          }),
      };

      const services = yield* builtAt(
        gitLayer.pipe(
          Layer.provide(Layer.succeed(ChildProcessSpawner, spawner))
        )
      );

      yield* invokeAt(
        Context.get(services, GitCommands).run("/repo", ["--version"])
      );
      assert.deepEqual(calls.splice(0), [["git", 200]]);

      const result = yield* invokeAt(
        Context.get(services, GitHub).pr("/repo", "1")
      );

      assert.deepEqual(result, {
        ...meta,
        baseFetched: true,
        headFetched: true,
      });
      assert.deepEqual(calls, [
        ["gh", 200],
        ["git", 200],
        ["git", 200],
      ]);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer))
  );
});

test("Worktree runs its build-time lstat with the invocation clock", async () => {
  await runPromise(
    Effect.gen(function* worktreeContext() {
      const native = yield* FileSystem.FileSystem;
      const directory = import.meta.dirname;
      const calls: number[] = [];

      const fs = {
        ...native,
        lstat: (path: string) =>
          Effect.gen(function* lstat() {
            calls.push(yield* Clock.currentTimeMillis);

            return yield* native.lstat(path);
          }),
      };

      const services = yield* builtAt(
        Worktree.layer.pipe(
          Layer.provide(gitLayer),
          Layer.provide(Layer.succeed(FileSystem.FileSystem, fs))
        )
      );

      assert.equal(
        yield* invokeAt(
          Context.get(services, Worktree).present(
            directory,
            "host-invocation-context.test.ts"
          )
        ),
        true
      );
      assert.deepEqual(calls, [200]);
    }).pipe(Effect.scoped, Effect.provide(nodeLayer))
  );
});
