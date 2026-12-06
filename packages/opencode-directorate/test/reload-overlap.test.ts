import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Data, Effect, Option, Schedule } from "effect";

import { ActivationIdSchema } from "../src/platform/activation-id.ts";
import { inspection } from "../src/platform/mailroom/inspect.ts";
import { inspectionDeadLetters, inspectionQuiet } from "./globals.ts";
import { verifyLogs } from "./logs.ts";
import { runWorker, withWorkerRoot } from "./overlap/worker.ts";
import { keepsCompatibility } from "./release-pin.ts";
import { withRevision } from "./wire/revision.ts";

class OverlapError extends Data.TaggedError("OverlapError")<{
  readonly cause: unknown;
}> {}

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const candidatePackageRoot = fileURLToPath(new URL("../", import.meta.url));

const stuckWorker = fileURLToPath(
  new URL("overlap/stuck-worker.ts", import.meta.url)
);

test("inspection observers track quiescence probes and dead letters", () => {
  const table = inspection();
  const initialDeadLetters = table.deadLetters;
  const busy = ActivationIdSchema.make("busy");

  assert.equal(inspectionDeadLetters(), initialDeadLetters);
  assert.equal(inspectionQuiet(), true);

  try {
    table.settled.set(busy, () => false);
    assert.equal(inspectionQuiet(), false);
    table.settled.set(busy, () => true);
    assert.equal(inspectionQuiet(), true);
    table.settled.clear();
    verifyLogs();
    table.deadLetters += 1;
    assert.equal(inspectionDeadLetters(), initialDeadLetters + 1);
    assert.throws(verifyLogs, /dropped 1 events \(dead letters\)/u);
  } finally {
    table.settled.clear();
  }
});

keepsCompatibility("hotOverlap", (title, verify) =>
  test(title, { timeout: 60_000 }, verify)
);

const ready = (root: string) =>
  Effect.tryPromise({
    catch: (cause) => new OverlapError({ cause }),
    try: (signal) =>
      readFile(path.join(root, "ready"), { encoding: "utf-8", signal }),
  }).pipe(
    Effect.retry({
      schedule: Schedule.spaced(10),
      while: ({ cause }) =>
        cause instanceof Error && "code" in cause && cause.code === "ENOENT",
    })
  );

const abortTestTimeout = 15_000;

test.concurrent(
  "overlap abort reaps a stuck worker group before removing its roots and source",
  { timeout: abortTestTimeout },
  async () => {
    const cancellation = new Error("cancel the stalled overlap worker");
    const controller = new AbortController();

    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(abortTestTimeout - 3000),
    ]);

    let workerRoot: string | undefined;
    let source: URL | undefined;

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
            source = new URL(".", entry);
            const running = runWorker(root, [stuckWorker], signal);
            const stopped = Promise.allSettled([running]);

            try {
              const record = await Effect.runPromise(ready(root), {
                signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
              });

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
                stat(root),
                stat(entry),
              ]);

              assert.ok(rootInfo.isDirectory());
              assert.ok(entryInfo.isFile());
            } finally {
              controller.abort();
              await stopped;
            }
          })
      ),
      (error) => error === cancellation
    );

    assert.ok(workerRoot && source);
    await assert.rejects(stat(workerRoot), { code: "ENOENT" });
    await assert.rejects(stat(source), { code: "ENOENT" });
  }
);
