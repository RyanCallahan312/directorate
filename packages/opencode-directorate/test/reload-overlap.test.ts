import { test } from "bun:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { inspectionDeadLetters, inspectionQuiet } from "./globals.ts";
import { verifyLogs } from "./logs.ts";
import { runWorker, withWorkerRoot } from "./overlap/worker.ts";
import { releasePin } from "./release-pin.ts";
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

// v0.2.2 acceptance: hot overlap remains supported on OpenCode 2.4.4, without a restart.
// Both activation orders must hand off one owner after the incumbent's write lands.
const reload = async (order: "reference first" | "candidate first") => {
  const controller = new AbortController();
  const { signal } = controller;

  try {
    await withRevision(
      {
        candidatePackageRoot,
        mode: "overlap",
        ref: releasePin.ref,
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
      }
    );
  } finally {
    controller.abort();
  }
};

test("mixed-revision reload: reference first", { timeout: 30_000 }, () =>
  reload("reference first")
);

test("mixed-revision reload: candidate first", { timeout: 30_000 }, () =>
  reload("candidate first")
);
