import { test } from "bun:test";
import assert from "node:assert/strict";

import {
  harness,
  reload,
  repo,
  sealOf,
  settled,
  testWorld,
} from "../harness.ts";
import { sealJson } from "../plugin-support.ts";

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
  assert.equal(sealJson(first).abandoned, true);
  assert.ok(sealJson(first).reportedAt);
  assert.equal(h.notices.length, 0);
  const entry = testWorld().entries.get(h.S("lead"))?.get("directorate-seal");
  assert.ok(entry);
  assert.ok(entry.includes(second));
  assert.ok(!entry.includes(first));

  const next = await reload(h);
  await assert.rejects(
    next.call("directorate_seal", { target }),
    new RegExp(`already holds an active containment seal ${second}`, "u")
  );
});
