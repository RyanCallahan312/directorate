import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { Effect, Layer, Result, Stream } from "effect";
import { ChildProcess } from "effect/process";
import {
  ChildProcessSpawner,
  makeHandle,
} from "effect/process/ChildProcessSpawner";

import { Git } from "../src/platform/git.ts";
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
          const git = yield* Git;

          return yield* git.changes(dir, yield* git.head(dir), ["[dir]"]);
        }).pipe(
          Effect.provide(Layer.fresh(Git.layer)),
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
