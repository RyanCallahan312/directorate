import { test } from "bun:test";
// Overlapping activations share durable records and contend for the same writer.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { harness, reload, repo, state, twoLocations } from "../harness.ts";
import { reviewHolder as holderOf } from "../process-claims.ts";

const readReceipts = (seal: string) => {
  const file = path.join(state, seal, "seal.json");
  assert.ok(
    file.startsWith(state),
    "the test reads only the harness's state root"
  );

  const stored: { regions: { ownerRead?: unknown }[] } = JSON.parse(
    readFileSync(file, "utf-8")
  );

  return stored.regions.filter((r) => r.ownerRead !== undefined).length;
};

test("a competing activation is refused while the first holds the review; a clean restart reopens it", async () => {
  const dir = repo();
  const first = await harness(dir, "handover");

  const { content } = await first.call("directorate_seal", {
    target: { kind: "local" },
  });

  const seal = first.sealOf(content);

  await first.call("directorate_diff", { seal });
  const held = await holderOf(seal);
  assert.ok(held, "the first activation's actor holds the review");

  const second = await harness(dir, "handover");
  await assert.rejects(
    second.call("directorate_diff", { seal }),
    /is already held by a Directorate writer/u
  );
  const retained = await holderOf(seal);
  assert.equal(retained?.epoch, held.epoch);
  const receipts = readReceipts(seal);
  assert.ok(receipts > 0);

  const reloaded = await reload(first);
  await reloaded.call("directorate_diff", { seal });
  const reopened = await holderOf(seal);
  assert.ok(reopened);
  assert.notEqual(reopened.epoch, held.epoch);
  assert.equal(readReceipts(seal), receipts);
});

test("two linked worktrees sharing the state root can write independent reviews", async () => {
  const primary = repo();
  const linked = path.join(primary, "linked");
  execFileSync("git", [
    "-C",
    primary,
    "worktree",
    "add",
    "-q",
    "--detach",
    linked,
  ]);
  writeFileSync(path.join(linked, "src/b.ts"), "export const b = 9\n");
  const { first, second } = await twoLocations(primary, linked);
  const target = { kind: "local" };

  const [a, b] = await Promise.all([
    first.call("directorate_seal", { target }),
    second.call("directorate_seal", { target }),
  ]);

  const aSeal = first.sealOf(a.content);
  const bSeal = second.sealOf(b.content);
  assert.notEqual(aSeal, bSeal);

  const [firstDiff, secondDiff] = await Promise.all([
    first.call("directorate_diff", { seal: aSeal }),
    second.call("directorate_diff", { seal: bSeal }),
  ]);

  assert.match(firstDiff.content, /export const b = 2/u);
  assert.match(secondDiff.content, /export const b = 9/u);
  assert.ok(readReceipts(aSeal) > 0);
  assert.ok(readReceipts(bSeal) > 0);
});
