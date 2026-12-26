import { test } from "bun:test";
import assert from "node:assert/strict";

import { runScoped } from "../effect-test.ts";
import {
  harness,
  reload,
  repo,
  sealOf,
  settled,
  testWorld,
} from "../harness.ts";
import { readSealJson } from "../plugin-support.ts";

test("abandoning files the prior review and leaves the new marker readable after reload", async () => {
  const h = await harness(repo());
  const target = { kind: "local" };
  const initial = await h.call("directorate_seal", { target });

  const replacement = await h.call("directorate_seal", {
    abandon: true,
    target,
  });

  const first = sealOf(initial.content);
  const second = sealOf(replacement.content);
  await settled();

  assert.notEqual(first, second);
  const abandoned = await runScoped(readSealJson(first));
  assert.equal(abandoned.abandoned, true);
  assert.ok(abandoned.reportedAt);
  assert.equal(h.notices.length, 0);
  const entry = testWorld().entries.get(h.S("lead"))?.get("directorate-seal");
  assert.ok(
    entry !== undefined && entry !== "",
    "the replacement review lost its session marker"
  );
  assert.ok(entry.includes(second));
  assert.ok(!entry.includes(first));

  const next = await reload(h);
  await assert.rejects(
    next.call("directorate_seal", { target }),
    new RegExp(`already holds an active containment seal ${second}`, "u")
  );
});
