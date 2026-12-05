import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { DateTime, Schema } from "effect";

import { Seal, SealJson } from "../../src/seal/record.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { dirs, harness, reload, repo, sealOf, state } from "../harness.ts";
import { onVirtualTime, sealJson } from "../plugin-support.ts";

const open = async (h: Awaited<ReturnType<typeof harness>>) => {
  const opened = await h.call("directorate_seal", {
    target: { kind: "local" },
  });

  return sealOf(opened.content);
};

test("ledger listing is repository-local", async () => {
  const first = await harness(repo());
  const second = await harness(repo());
  const own = await open(first);
  const other = await open(second);
  const { content } = await first.call("directorate_ledger_list", {});
  assert.ok(content.includes(own));
  assert.ok(!content.includes(other));

  const outsideGit = mkdtempSync(path.join(tmpdir(), "directorate-no-repo-"));
  dirs.push(outsideGit);

  const outside = await harness(outsideGit);
  const empty = await outside.call("directorate_ledger_list", {});
  assert.equal(
    empty.content,
    "No Directorate seals found for this repository."
  );
});

test("ledger listing identifies the latest reported review even with newer open seals", async () => {
  const h = await harness(repo());
  const base = sealJson(await open(h));

  const report = (rawId: string, at: string) => {
    const id = SealIdSchema.make(rawId);
    const dir = path.join(state, id);
    mkdirSync(dir);

    const seal = Seal.make({
      ...base,
      id,
      reportedAt: DateTime.makeUnsafe(at),
    });

    writeFileSync(
      path.join(dir, "seal.json"),
      Schema.encodeSync(SealJson)(seal)
    );
  };

  const olderSeal = "directorate-20250101000000-a00001";
  report(olderSeal, "2025-03-02T00:00:00.000Z");
  report("directorate-20250102000000-a00002", "2025-03-01T00:00:00.000Z");

  const listed = await h.call("directorate_ledger_list", {});
  assert.ok(
    listed.content.startsWith(
      `Latest reported seal (re-check this one): \`${olderSeal}\``
    )
  );
});

test("the returning Liaison reopens its saved review without double-counting a read; a stranger cannot write it", async () => {
  const h = await harness(repo());
  const seal = await open(h);
  const args = { regions: ["R1"], seal };
  const read = await h.call("directorate_diff", args);
  assert.match(read.content, /coverage 1\/2/u);
  const file = path.join(state, seal, "seal.json");
  const before = readFileSync(file, "utf-8");
  const stamp = statSync(file);
  const returning = await reload(h);

  await assert.rejects(
    returning.call(
      "directorate_coverage",
      {
        disposition: "skipped",
        note: "not mine",
        regions: ["R1"],
        seal,
      },
      "directorate_liaison",
      "stranger"
    ),
    /Only the session that sealed/u
  );

  const stranger = await returning.call(
    "directorate_seal",
    { resume: seal, target: { kind: "local" } },
    "directorate_liaison",
    "stranger"
  );

  assert.notEqual(sealOf(stranger.content), seal);

  const repeated = await returning.call("directorate_diff", args);
  assert.match(repeated.content, /coverage 1\/2/u);
  assert.equal(readFileSync(file, "utf-8"), before);
  const after = statSync(file);
  assert.equal(after.ino, stamp.ino);
  assert.equal(after.mtimeMs, stamp.mtimeMs);
  await returning.call("directorate_diff", { seal });
  assert.notEqual(readFileSync(file, "utf-8"), before);
  assert.equal(sealJson(seal).ownerSession, returning.S("lead"));
});

test("an expired review stays discoverable, refuses new work, and can be filed explicitly", () =>
  onVirtualTime(async ({ adjust, load }) => {
    const h = await load(repo(), "expired");

    const opened = await h.call("directorate_seal", {
      budget_minutes: 10,
      target: { kind: "local" },
    });

    const seal = sealOf(opened.content);

    await adjust("11 minutes");
    const returning = await reload(h);
    const listed = await returning.call("directorate_ledger_list", {});
    assert.ok(listed.content.includes(seal));
    assert.match(listed.content, /expired/u);
    assert.equal(sealJson(seal).reportedAt, undefined);
    await assert.rejects(
      returning.call("directorate_diff", { seal }),
      /lockdown/u
    );

    const filed = await returning.call("directorate_report", { seal });
    assert.match(filed.content, /status: \*\*partial\*\*/u);
    assert.ok(sealJson(seal).reportedAt);
  }));

test("target drift holds filing once; recheck pins a fresh seal and carries valid coverage", async () => {
  const dir = repo();
  const h = await harness(dir);
  const seal = await open(h);
  await h.call("directorate_diff", { seal });
  writeFileSync(path.join(dir, "src/a.ts"), "export const a = 3\n");

  await assert.rejects(
    h.call("directorate_report", { seal }),
    /Protocol hold \(Containment Drift\)/u
  );
  const filed = await h.call("directorate_report", { seal });
  assert.match(filed.content, /Containment drift/u);
  assert.deepEqual(sealJson(seal).staleFiles, ["src/a.ts"]);

  const check = await h.call("directorate_seal", { recheck: seal });
  const next = sealOf(check.content);
  assert.notEqual(next, seal);
  assert.equal(sealJson(next).recheckOf, seal);
  assert.match(check.content, /Changed since the earlier review: src\/a\.ts/u);

  const priorUnchanged = sealJson(seal).regions.filter(
    (region) => region.file === "src/b.ts"
  );

  const carried = sealJson(next).regions.filter(
    (region) => region.file === "src/b.ts"
  );

  assert.ok(priorUnchanged.length > 0);
  assert.deepEqual(
    carried.map((region) => region.ownerRead),
    priorUnchanged.map((region) => region.ownerRead)
  );
  assert.ok(
    sealJson(next).regions.some(
      (region) => region.file === "src/a.ts" && !region.ownerRead
    )
  );
});
