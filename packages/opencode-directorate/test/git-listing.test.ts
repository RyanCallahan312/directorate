import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { Deferred, Effect, Fiber, Layer, Result, Stream } from "effect";
import { ChildProcess } from "effect/process";
import {
  ChildProcessSpawner,
  ExitCode,
  makeHandle,
} from "effect/process/ChildProcessSpawner";
import { TestClock } from "effect/testing";

import { GitHistory, gitLayer, GitListing } from "../src/platform/git.ts";
import { verifyLogs } from "./logs.ts";
import { repo, run, write } from "./review-support.ts";

afterEach(verifyLogs);

test("combined listing retries with independent legacy caps only on stdout overflow", async () => {
  const dir = repo({ "[dir]/tracked": "base\n" });
  write(dir, "[dir]/? new", "extra\n");
  write(dir, "outside", "not scoped\n");

  // Share one chunk rather than allocating 256 MiB to exercise the production cap.
  const block = new Uint8Array(64 * 1024);

  const overCap = Stream.fromIterable(
    Array.from({ length: 4097 }, () => block)
  );

  const listingWithOverflow = (output: "stdout" | "stderr") =>
    run(
      Effect.gen(function* simulateOverflow() {
        const native = yield* ChildProcessSpawner;
        const listings: string[] = [];

        const spawner = {
          ...native,
          spawn: (request: ChildProcess.Command) => {
            const child = native.spawn(request);

            if (
              !ChildProcess.isStandardCommand(request) ||
              !request.args.includes("ls-files")
            ) {
              return child;
            }

            if (!request.args.includes("--cached")) {
              listings.push(
                request.args.includes("--others") ? "others" : "index"
              );

              return child;
            }

            listings.push("combined");

            return child.pipe(
              Effect.map((handle) =>
                makeHandle({ ...handle, [output]: overCap })
              )
            );
          },
        };

        const changes = yield* Effect.gen(function* changes() {
          const listing = yield* GitListing;
          const history = yield* GitHistory;

          return yield* listing.changes(dir, yield* history.head(dir), [
            "[dir]",
          ]);
        }).pipe(
          Effect.provide(Layer.fresh(gitLayer)),
          Effect.provideService(ChildProcessSpawner, spawner),
          Effect.result
        );

        return { changes, listings };
      })
    );

  const stdout = await listingWithOverflow("stdout");
  assert.deepEqual(Result.getOrThrow(stdout.changes), {
    gone: new Set(),
    hidden: [],
    names: ["[dir]/? new"],
  });
  assert.deepEqual(stdout.listings.toSorted(), ["combined", "index", "others"]);

  const stderr = await listingWithOverflow("stderr");
  assert.deepEqual(stderr.listings, ["combined"]);
  assert.ok(Result.isFailure(stderr.changes));
  assert.equal(
    stderr.changes.failure.message,
    "git ls-files failed: stderr exceeded 268435456 bytes"
  );
});

test("split listing spends the remainder of the original deadline", async () => {
  const expired = await run(
    Effect.gen(function* listingDeadline() {
      const native = yield* ChildProcessSpawner;

      const handle = yield* native.spawn(
        ChildProcess.make(process.execPath, ["-e", ""])
      );

      const started = yield* Deferred.make<true>();
      const splitting = yield* Deferred.make<true>();
      const block = new Uint8Array(64 * 1024);

      const overflow = Deferred.succeed(started, true).pipe(
        Effect.andThen(Effect.sleep("119 seconds")),
        Effect.as(block),
        Stream.fromEffect,
        Stream.concat(
          Stream.fromIterable(Array.from({ length: 4096 }, () => block))
        )
      );

      const spawner = {
        ...native,
        spawn: (request: ChildProcess.Command) => {
          const args = ChildProcess.isStandardCommand(request)
            ? request.args
            : [];

          const listing = args.includes("ls-files");

          if (listing && !args.includes("--cached")) {
            return Deferred.succeed(splitting, true).pipe(
              Effect.andThen(Effect.never)
            );
          }

          return Effect.succeed(
            makeHandle({
              ...handle,
              exitCode: Effect.succeed(ExitCode(0)),
              stderr: Stream.empty,
              stdout: listing ? overflow : Stream.empty,
            })
          );
        },
      };

      const fiber = yield* GitListing.use((git) =>
        git.changes("/repo", "base", ["[literal]"])
      ).pipe(
        Effect.provide(Layer.fresh(gitLayer)),
        Effect.provideService(ChildProcessSpawner, spawner),
        Effect.flip,
        Effect.forkChild
      );

      yield* Deferred.await(started);
      yield* TestClock.adjust("119 seconds");
      yield* Deferred.await(splitting);
      yield* TestClock.adjust("1 second");

      const exit = fiber.pollUnsafe();

      assert.ok(exit, "the original deadline must end the split listing");

      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped)
  );

  assert.equal(expired.message, "git ls-files failed: timed out after 120s");
});
