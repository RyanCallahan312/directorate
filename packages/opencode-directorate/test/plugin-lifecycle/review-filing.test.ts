import { test } from "bun:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { runPromise, testSignal } from "../logs.ts";
import { beginReview } from "./review-commands.ts";

test("a report that holds leaves the review open; a later report files it", async () => {
  const { h, seal, stored } = await beginReview();
  const report = stored("report.md");

  await assert.rejects(
    h.call("directorate_report", { seal }),
    /Protocol hold/u
  );
  assert.equal(
    existsSync(report),
    false,
    "a held filing has no saved directive"
  );

  const { content } = await h.call("directorate_report", {
    approach: "Fits.",
    seal,
  });

  assert.match(content, /Directorate Directive/u);
  assert.match(content, /Fits\./u);
  assert.equal(readFileSync(report, "utf-8"), content);

  const shown = await h.call("directorate_report", { seal });
  assert.equal(shown.content, content);
});

test("replacing a review files its abandoned directive", async () => {
  const { h, seal, stored } = await beginReview();

  const replacement = await h.call("directorate_seal", {
    abandon: true,
    mode: "default",
    target: { kind: "local" },
  });

  assert.notEqual(h.sealOf(replacement.content), seal);
  const directive = readFileSync(stored("report.md"), "utf-8");
  const shown = await h.call("directorate_report", { seal });

  assert.match(directive, /abandoned/iu);
  assert.equal(shown.content, directive);
});

test("directorate_refresh re-pins a moved target only once", async () => {
  const { dir, h, seal } = await beginReview();
  writeFileSync(path.join(dir, "src/b.ts"), "export const b = 3\n");

  const { content } = await h.call("directorate_refresh", { seal });
  assert.match(content, /Re-contained/u);
  const diff = await h.call("directorate_diff", { seal });
  assert.match(diff.content, /\+export const b = 3/u);

  await assert.rejects(
    h.call("directorate_refresh", { seal }),
    /already re-contained once/u
  );
});

test("a refresh its caller cancels before the commit commits nothing, and the review serves the next command", async () => {
  const { commands, dir, h, seal, stored } = await beginReview();
  const before = readFileSync(stored("seal.json"), "utf-8");
  writeFileSync(path.join(dir, "src/b.ts"), "export const b = 4\n");

  const blocker = commands.holdNextGit();
  const cancel = new AbortController();
  const signal = AbortSignal.any([cancel.signal, testSignal()]);

  const pending = h.call(
    "directorate_refresh",
    { seal },
    "directorate_liaison",
    "lead",
    (effect) => runPromise(effect, { signal })
  );

  try {
    await Promise.race([
      blocker.entered,
      pending.then(() => assert.fail("refresh answered before reaching Git")),
    ]);
    cancel.abort();
    await assert.rejects(pending, /interrupt/iu);
    assert.equal(readFileSync(stored("seal.json"), "utf-8"), before);
  } finally {
    blocker.release();
  }

  const { content } = await h.call("directorate_refresh", { seal });
  const diff = await h.call("directorate_diff", { seal });

  assert.match(content, /Re-contained/u);
  assert.match(diff.content, /\+export const b = 4/u);
});
