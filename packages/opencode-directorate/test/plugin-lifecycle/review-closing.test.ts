// A reported review's epilogue runs in its actor's `closing`, after the filing's caller has its answer, and runs again
// whenever the actor comes up for a reported seal (after a reload, say): the owner hears of an unattended filing once.
import assert from "node:assert/strict";
import { test } from "node:test";

import { harness, reload, repo, sealOf, testWorld } from "../harness.ts";

test("a reload that runs a filing's epilogue again tells the owner once: the notice has one host message id", async () => {
  const h = await harness(repo(), "closing-once");

  const first = await h.call("directorate_seal", {
    mode: "default",
    target: { kind: "local" },
  });

  const seal = sealOf(first.content);
  const about = (text: string) => text.includes(`directive for ${seal}`);

  // Abandoned for a new review: filed unattended, and its owner is told.
  await h.call("directorate_seal", {
    abandon: true,
    mode: "default",
    target: { kind: "local" },
  });

  assert.equal(h.notices.filter(about).length, 1);

  // Showing the saved report brings the reported review's actor up again in `closing`, which runs the epilogue again.
  const reloaded = await reload(h);
  const shown = await reloaded.call("directorate_report", { seal });

  assert.match(shown.content, /Directive/u);
  assert.equal(reloaded.notices.filter(about).length, 0, "not told again");
  assert.equal(
    testWorld().inbox.items.filter(
      (item) => item.type === "synthetic" && about(item.payload.text)
    ).length,
    1,
    "one notice in the owner's inbox"
  );
});
