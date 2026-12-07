import { test } from "bun:test";
import assert from "node:assert/strict";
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
    await Bun.file(report).exists(),
    false,
    "a held filing has no saved directive"
  );

  const { content } = await h.call("directorate_report", {
    approach: "Fits.",
    seal,
  });

  assert.match(content, /Directorate Directive/u);
  assert.match(content, /Fits\./u);
  assert.equal(await Bun.file(report).text(), content);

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
  const directive = await Bun.file(stored("report.md")).text();
  const shown = await h.call("directorate_report", { seal });

  assert.match(directive, /abandoned/iu);
  assert.equal(shown.content, directive);
});

test("a report its caller cancels before commit writes nothing, and the review serves the next command", async () => {
  const { commands, dir, h, seal, stored } = await beginReview();
  await h.call("directorate_diff", { seal });
  const before = await Bun.file(stored("seal.json")).text();

  const blocker = commands.holdNextGit();
  const cancel = new AbortController();
  const signal = AbortSignal.any([cancel.signal, testSignal()]);

  const pending = h.call(
    "directorate_report",
    { seal },
    "directorate_liaison",
    "lead",
    (effect) => runPromise(effect, { signal })
  );

  try {
    await Promise.race([
      blocker.entered,
      pending.then(() => assert.fail("report answered before reaching Git")),
    ]);
    cancel.abort();
    await assert.rejects(pending, /interrupt/iu);
    assert.equal(await Bun.file(stored("seal.json")).text(), before);
  } finally {
    blocker.release();
  }

  await Bun.write(path.join(dir, "src/b.ts"), "export const b = 4\n");
  await assert.rejects(
    h.call("directorate_report", { seal }),
    /Containment Drift/u
  );
  const { content } = await h.call("directorate_report", { seal });
  assert.match(content, /Directorate Directive/u);
});
