import { afterAll, beforeAll, test } from "bun:test";
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { inspectionDeadLetters, inspectionQuiet } from "./globals.ts";
import { verifyLogs } from "./logs.ts";
import { runWorker, withWorkerRoot } from "./overlap/worker.ts";
import { keepsCompatibility, releasePin } from "./release-pin.ts";
import { withRevision } from "./wire/revision.ts";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const candidatePackageRoot = fileURLToPath(new URL("../", import.meta.url));
const candidate = new URL("../src/index.ts", import.meta.url);
const worker = fileURLToPath(new URL("overlap/run.ts", import.meta.url));

const stuckWorker = fileURLToPath(
  new URL("overlap/stuck-worker.ts", import.meta.url)
);

test("inspection observers never install a slot or accept a malformed one", () => {
  const slot = Symbol.for("@rc312/opencode-directorate/inspect@1");
  const settled = new Map<string, unknown>();
  const table = { deadLetters: 0, layout: 1, settled };

  assert.equal(inspectionDeadLetters(), 0);
  assert.equal(inspectionQuiet(), true);
  assert.equal(Object.hasOwn(globalThis, slot), false);

  try {
    for (const [value, message] of [
      [undefined, /inspect@1\.layout/u],
      [{ ...table, layout: 2 }, /inspect@1\.layout/u],
      [{ layout: 1, settled }, /inspect@1\.deadLetters/u],
      [{ ...table, deadLetters: "0" }, /inspect@1\.deadLetters/u],
      [
        { deadLetters: 0, layout: 1 },
        /inspect@1\.settled must be a native Map/u,
      ],
      [{ ...table, settled: [] }, /inspect@1\.settled must be a native Map/u],
    ] as const) {
      Object.defineProperty(globalThis, slot, { configurable: true, value });
      assert.throws(inspectionQuiet, message);
      assert.throws(verifyLogs, message);
    }

    Object.defineProperty(globalThis, slot, {
      configurable: true,
      value: table,
    });
    settled.set("busy", () => false);
    assert.equal(inspectionQuiet(), false);
    settled.set("broken", 0);
    assert.throws(
      inspectionQuiet,
      /inspect@1\.settled probe for broken must be a function/u
    );
    assert.throws(
      verifyLogs,
      /inspect@1\.settled probe for broken must be a function/u
    );
    settled.delete("broken");
    settled.set("busy", () => "quiet");
    assert.throws(
      inspectionQuiet,
      /inspect@1\.settled probe for busy must return boolean/u
    );
    settled.set("busy", () => true);
    assert.equal(inspectionQuiet(), true);
    settled.clear();
    verifyLogs();
    table.deadLetters += 1;
    assert.equal(inspectionDeadLetters(), 1);
    assert.throws(verifyLogs, /dropped 1 events \(dead letters\)/u);
  } finally {
    Reflect.deleteProperty(globalThis, slot);
  }
});

// v0.2.2 acceptance: hot overlap remains supported on OpenCode 2.4.4, without a restart.
// Both activation orders must hand off one owner after the incumbent's write lands.
const reload = async (
  entry: URL,
  order: "reference first" | "candidate first",
  signal: AbortSignal
) => {
  const stdout = await withWorkerRoot((root) =>
    runWorker(root, [worker, candidate.href, entry.href, order], signal)
  );

  assert.match(
    stdout,
    /(?:ℹ|#) pass 1\b|\b1 pass\b/u,
    "the worker completed its check"
  );
};

if (keepsCompatibility("hotOverlap", test)) {
  const timeout = 30_000;
  const source = Promise.withResolvers<URL>();
  const release = Promise.withResolvers<null>();
  const runs: Promise<void>[] = [];
  let lifetime: Promise<null> | undefined;

  beforeAll(
    async () => {
      lifetime = withRevision(
        {
          candidatePackageRoot,
          mode: "overlap",
          ref: releasePin.ref,
          repoRoot,
        },
        ({ entry }) => {
          source.resolve(entry);

          return release.promise;
        }
      );
      await Promise.race([source.promise, lifetime]);
    },
    { timeout }
  );

  afterAll(
    async () => {
      // Keep the source until both workers have been reaped, including on timeout.
      await Promise.allSettled(runs);
      release.resolve(null);
      await lifetime;
    },
    { timeout }
  );

  for (const order of ["reference first", "candidate first"] as const) {
    test.concurrent(
      `mixed-revision reload: ${order}`,
      { timeout },
      async () => {
        // Concurrent tests cannot use onTestFinished. Leave time to reap the worker before Bun's timeout.
        const signal = AbortSignal.timeout(timeout - 3000);
        const running = reload(await source.promise, order, signal);

        runs.push(running);
        await running;
      }
    );
  }
}

const ready = async (root: string, signal: AbortSignal): Promise<string> => {
  try {
    return await readFile(path.join(root, "ready"), {
      encoding: "utf-8",
      signal,
    });
  } catch (error) {
    if (!(
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT"
    )) {
      throw error;
    }

    await delay(10, undefined, { signal });

    return ready(root, signal);
  }
};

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
              const record = await ready(
                root,
                AbortSignal.any([signal, AbortSignal.timeout(3000)])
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

              assert.equal(
                await Promise.race([
                  interrupted.then(() => true),
                  delay(3000, false, { ref: false }),
                ]),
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
