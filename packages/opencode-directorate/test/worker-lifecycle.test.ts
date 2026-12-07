import { test } from "bun:test";
import assert from "node:assert/strict";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  Data,
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Schedule,
} from "effect";

import { runWorker, withWorkerRoot } from "./overlap/worker.ts";
import { withRevision } from "./wire/revision.ts";

class OverlapError extends Data.TaggedError("OverlapError")<{
  readonly cause: unknown;
}> {}

const paths = Effect.runSync(Path.Path.pipe(Effect.provide(NodePath.layer)));
const repoRoot = paths.resolve(import.meta.dirname, "../../..");
const candidatePackageRoot = paths.resolve(import.meta.dirname, "..");

const stuckWorker = Bun.fileURLToPath(
  new URL("overlap/stuck-worker.ts", import.meta.url)
);

const notFound = Predicate.isTagged("NotFound");

const ready = (root: string) =>
  FileSystem.FileSystem.use((files) =>
    files.readFileString(paths.join(root, "ready")).pipe(
      Effect.retry({
        schedule: Schedule.spaced(10),
        while: ({ reason }) => notFound(reason),
      })
    )
  );

const stat = (location: string) =>
  FileSystem.FileSystem.use((files) => files.stat(location)).pipe(
    Effect.provide(NodeFileSystem.layer)
  );

const abortTestTimeout = 15_000;

test.concurrent(
  "worker abort reaps a stuck worker group before removing its roots and source",
  { timeout: abortTestTimeout },
  async () => {
    const cancellation = new Error("cancel the stalled overlap worker");
    const controller = new AbortController();

    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(abortTestTimeout - 3000),
    ]);

    let workerRoot: string | undefined;
    let source: string | undefined;

    await assert.rejects(
      withRevision(
        {
          candidatePackageRoot,
          mode: "overlap",
          ref: "HEAD",
          repoRoot,
          signal,
        },
        ({ entry }) =>
          withWorkerRoot(async (root) => {
            workerRoot = root;
            source = await Effect.runPromise(
              paths.fromFileUrl(new URL(".", entry))
            );
            const entryPath = await Effect.runPromise(paths.fromFileUrl(entry));
            const running = runWorker(root, [stuckWorker], signal);
            const stopped = Promise.allSettled([running]);

            try {
              const record = await Effect.runPromise(
                ready(root).pipe(Effect.provide(NodeFileSystem.layer)),
                { signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]) }
              );

              const [workerPid, childPid] = record.split(" ").map(Number);

              assert.ok(
                workerPid && childPid,
                `invalid worker readiness: ${record}`
              );
              assert.equal(process.kill(workerPid, 0), true);
              assert.equal(process.kill(childPid, 0), true);

              const interrupted = assert.rejects(running, /interrupt/iu);
              controller.abort(cancellation);

              const completion = await Effect.runPromise(
                Effect.tryPromise({
                  catch: (cause) => new OverlapError({ cause }),
                  try: () => interrupted,
                }).pipe(Effect.timeoutOption(3000))
              );

              assert.equal(
                Option.isSome(completion),
                true,
                "abort did not finish while the descendant was holding the output pipes"
              );

              assert.throws(() => process.kill(workerPid, 0), {
                code: "ESRCH",
              });
              assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });

              const [rootInfo, entryInfo] = await Promise.all([
                Effect.runPromise(stat(root)),
                Effect.runPromise(stat(entryPath)),
              ]);

              assert.equal(rootInfo.type, "Directory");
              assert.equal(entryInfo.type, "File");
            } finally {
              controller.abort();
              await stopped;
            }
          })
      ),
      (error) => error === cancellation
    );

    assert.ok(workerRoot && source);

    const rootFailure = await Effect.runPromise(
      stat(workerRoot).pipe(Effect.flip)
    );

    const sourceFailure = await Effect.runPromise(
      stat(source).pipe(Effect.flip)
    );

    assert.ok(notFound(rootFailure.reason));
    assert.ok(notFound(sourceFailure.reason));
  }
);
