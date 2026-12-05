import { test } from "bun:test";
// Lockless reads (plan R6): a read serves the live actor's seal where this activation holds the review, and the stored
// seal elsewhere, claiming nothing: a read from another Location never takes the review over.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";

import { harness, present, repo, sealOf } from "../harness.ts";
import { reviewHolder as holderOf } from "../process-claims.ts";
import { beginReview } from "./review-commands.ts";

test("a read from another Location serves the stored seal and leaves the review with the activation that holds it", async () => {
  // One Liaison session, seen by two Locations (its review is the first one's).
  const here = await harness(repo(), "lockless");
  const there = await harness(repo(), "lockless");

  const sealed = await here.call("directorate_seal", {
    mode: "default",
    target: { kind: "local" },
  });

  const seal = sealOf(sealed.content);

  await here.call("directorate_diff", { seal });
  const holder = await holderOf(seal);
  assert.ok(holder, "the review's actor runs where it was sealed");

  const waited = await there.call("directorate_wait", { seal });

  assert.match(
    waited.content,
    /No Auditor, Seat, or Compliance runs are running/u
  );
  assert.deepEqual(await holderOf(seal), holder, "nothing changed hands");
});

test("every lockless read from another Location (the reading tools, the ledger list, permissions, the session prefix) leaves the review where it is held", async () => {
  const here = await harness(repo(), "lockless-all");
  const there = await harness(repo(), "lockless-all");

  const sealed = await here.call("directorate_seal", {
    mode: "default",
    target: { kind: "local" },
  });

  const seal = sealOf(sealed.content);

  await here.call("directorate_diff", { seal });
  const holder = await holderOf(seal);
  assert.ok(holder, "the review's actor runs where it was sealed");

  await there.call("directorate_read", { path: "src/a.ts", seal });
  await there.call("directorate_ls", { seal });
  await there.call("directorate_grep", { pattern: "div", seal });
  await there.call("directorate_history", { kind: "log", seal });
  await there.call("directorate_ledger_list", { seal });
  await present(there.hooks["permission.evaluate"])({
    action: "read",
    resources: ["src/a.ts"],
    sessionID: there.S("lead"),
  });
  await there.modelContext(there.S("lead"));

  assert.deepEqual(await holderOf(seal), holder, "nothing changed hands");
});

test("lockless reads answer at once while the review's actor is busy in a long command", async () => {
  const { commands, dir, h, seal } = await beginReview();
  await h.call("directorate_diff", { seal });
  writeFileSync(path.join(dir, "src/b.ts"), "export const b = 5\n");

  const blocker = commands.holdNextGit();

  const filing = assert.rejects(
    h.call("directorate_report", { seal }),
    /Containment Drift/u
  );

  const lead = h.S("lead");

  try {
    await Promise.race([
      blocker.entered,
      filing.then(() => assert.fail("report answered before reaching Git")),
    ]);

    const [read, waited] = await Promise.all([
      h.call("directorate_read", { path: "src/b.ts", seal }),
      h.call("directorate_wait", { seal }),
      h.modelContext(lead),
      present(h.hooks["permission.evaluate"])({
        action: "read",
        resources: ["src/b.ts"],
        sessionID: lead,
      }),
    ]);

    assert.match(read.content, /export const b = 2/u);
    assert.match(
      waited.content,
      /No Auditor, Seat, or Compliance runs are running/u
    );
  } finally {
    blocker.release();
    await filing;
  }
});
