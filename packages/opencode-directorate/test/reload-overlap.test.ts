import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { inspectionDeadLetters, inspectionQuiet } from "./globals.ts";
import { verifyLogs } from "./logs.ts";
import {
  runWorker,
  withWorkerRoot,
  workerProcessExists,
} from "./overlap/worker.ts";
import { withRevision } from "./wire/revision.ts";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const candidatePackageRoot = fileURLToPath(new URL("../", import.meta.url));
const candidate = new URL("../src/index.ts", import.meta.url);
const worker = fileURLToPath(new URL("overlap/run.ts", import.meta.url));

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

const reference = () => {
  const ref = process.env.DIRECTORATE_OVERLAP_REFERENCE ?? "refs/tags/v0.2.0";
  assert.ok(
    ref === "refs/tags/v0.2.0" || ref === "refs/tags/sem-base",
    "overlap runs against the previous release, or sem-base for admission"
  );

  return ref;
};

const reload = (
  order: "reference first" | "candidate first",
  signal: AbortSignal
) =>
  withRevision(
    {
      candidatePackageRoot,
      mode: "overlap",
      ref: reference(),
      repoRoot,
      signal,
    },
    async ({ entry }) => {
      const stdout = await withWorkerRoot((root) =>
        runWorker(root, [worker, candidate.href, entry.href, order], signal)
      );

      assert.match(
        stdout,
        /(?:ℹ|#) pass 1\b|\b1 pass\b/u,
        "the worker completed its check"
      );

      return stdout;
    }
  );

test(
  "mixed-revision reload: reference first",
  { timeout: 30_000 },
  async ({ signal }) => {
    await reload("reference first", signal);
  }
);

test(
  "mixed-revision reload: candidate first",
  { timeout: 30_000 },
  async ({ signal }) => {
    assert.match(
      await reload("candidate first", signal),
      /live cross-copy reload|\b1 pass\b/u
    );
  }
);

const ready = async (file: string, signal: AbortSignal): Promise<string> => {
  try {
    return await readFile(file, "utf-8");
  } catch (error) {
    if (!(
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT"
    )) {
      throw error;
    }

    await delay(10, undefined, { signal });

    return ready(file, signal);
  }
};

const waitForExit = async (pid: number, signal: AbortSignal): Promise<void> => {
  if (await workerProcessExists(pid, "process")) {
    await delay(10, undefined, { signal });
    await waitForExit(pid, signal);
  }
};

for (const [mode, title] of [
  [
    "stuck",
    "overlap abort reaps a stuck worker group before removing its roots and source",
  ],
  [
    "exit",
    "overlap abort reaps inherited streams after the test process has exited",
  ],
] as const) {
  // The outer watchdog includes Git staging and cleanup; the worker checks keep their own bounds.
  test(title, { timeout: 120_000 }, ({ signal }) =>
    withWorkerRoot(async (controlRoot) => {
      const abort = new AbortController();
      const childSignal = AbortSignal.any([signal, abort.signal]);

      const fixture = fileURLToPath(
        new URL("overlap/stuck-worker.ts", import.meta.url)
      );

      let workerRoot: string | undefined;
      let revisionPath: string | undefined;
      const release = path.join(controlRoot, "release");

      await assert.rejects(
        withRevision(
          {
            candidatePackageRoot,
            mode: "overlap",
            ref: reference(),
            repoRoot,
            signal: childSignal,
          },
          async ({ entry }) => {
            revisionPath = fileURLToPath(new URL(".", entry));

            await withWorkerRoot(async (root) => {
              workerRoot = root;

              const captured = Promise.withResolvers<true>();

              const stopped = Promise.allSettled([
                runWorker(
                  root,
                  [fixture, mode, release],
                  childSignal,
                  (stdout, stderr) => {
                    if (
                      stdout.includes("stuck stdout") &&
                      stderr.includes("stuck stderr")
                    ) {
                      captured.resolve(true);
                    }
                  }
                ),
              ]);

              try {
                const record = await ready(path.join(root, "ready"), signal);

                const [group, testPid, childPid] = record
                  .split(" ")
                  .map(Number);

                assert.ok(group && testPid && childPid);

                if (mode === "exit") {
                  await waitForExit(testPid, signal);
                  assert.equal(
                    await workerProcessExists(childPid, "process"),
                    true,
                    "descendant still holds the inherited pipes"
                  );
                }

                assert.equal(
                  await Promise.race([
                    captured.promise,
                    stopped,
                    delay(3000, false, { ref: false }),
                  ]),
                  true,
                  "both output streams were captured before abort"
                );
                abort.abort();

                const result = await Promise.race([
                  stopped,
                  delay(3000, null, { ref: false }),
                ]);

                assert.ok(
                  result,
                  "abort did not reap the worker group while the inherited pipes were held"
                );
                const [outcome] = result;
                assert.ok(
                  outcome?.status === "rejected",
                  "abort rejected the worker"
                );
                assert.equal(
                  await workerProcessExists(group, "group"),
                  false,
                  "worker group is gone"
                );
                assert.equal(
                  await workerProcessExists(childPid, "process"),
                  false,
                  "worker descendant is gone"
                );

                const [roots, source] = await Promise.all([
                  stat(root),
                  stat(entry),
                ]);

                assert.ok(
                  roots.isDirectory() && source.isFile(),
                  "cleanup has not run before reap"
                );
                throw outcome.reason;
              } finally {
                abort.abort();

                try {
                  await writeFile(release, "");
                } finally {
                  await stopped;
                }
              }
            });
          }
        ),
        /overlap worker aborted \(SIGKILL\)\nstdout:\nstuck stdout[\s\S]*stderr:\nstuck stderr/u
      );
      assert.ok(workerRoot && revisionPath);
      await assert.rejects(stat(workerRoot), { code: "ENOENT" });
      await assert.rejects(stat(revisionPath), { code: "ENOENT" });
    })
  );
}
