import { test } from "bun:test";
import assert from "node:assert/strict";
import path from "node:path";

import { Schema, Effect, FileSystem } from "effect";

import { runScoped } from "../effect-test.ts";
import { globalSettings, harness, present, repo, state } from "../harness.ts";

test("the root installs one Review context callback that uses the activation's settings", async () => {
  await Bun.write(globalSettings, JSON.stringify({ mode: "deep-audit" }), {
    createPath: true,
  });
  const h = await harness(repo());
  const system: { text: string; type: "text" }[] = [];

  await present(h.hooks["session.context"])({
    agent: "directorate_liaison",
    sessionID: h.S("lead"),
    system,
    tools: {},
  });

  assert.equal(system.length, 1);
  const guide = present(system[0]?.text);
  assert.match(guide, /^\[directorate settings\] profile deep-audit/u);
  assert.match(guide, /"iterate".*Quick feedback/u);
  assert.match(guide, /"standard".*Routine pull requests/u);
  assert.match(guide, /"deep-audit".*High-risk/u);
});

// Records migrate at boot, settings on their first load: the store tests own the migrated bytes of each.
test("[case:station-boot-migration] the Station's boot migrates a released review before any tool is served, and that tool's settings load migrates released settings", async () => {
  const legacy = await Bun.file(
    new URL("../stored/seal.json", import.meta.url)
  ).text();

  const ledger = await Bun.file(
    new URL("../stored/ledger.json", import.meta.url)
  ).text();

  const { id } = Schema.decodeSync(
    Schema.fromJsonString(Schema.Struct({ id: Schema.String }))
  )(legacy);

  const review = path.join(state, id);

  // The shared state root stands in for one an earlier release left behind: unstamped.
  await Bun.file(path.join(state, "migrations.json"))
    .delete()
    .catch(() => {});
  await Bun.write(path.join(review, "seal.json"), legacy, { createPath: true });
  await Bun.write(path.join(review, "ledger.json"), ledger);
  await Bun.write(globalSettings, '{"mode":"full"}\n', { createPath: true });

  const h = await harness(repo());

  const { content } = await h.call(
    "directorate_configure",
    { action: "show" },
    "build",
    "cfg"
  );

  assert.match(content, /^Effective: mode deep-audit\.$/mu);
  assert.equal(
    await Bun.file(path.join(review, "seal.json")).text(),
    JSON.stringify(
      {
        ...Schema.decodeSync(
          Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))
        )(legacy),
        mode: "deep-audit",
      },
      null,
      2
    )
  );
  assert.deepEqual(await Bun.file(path.join(state, "migrations.json")).json(), {
    records: 2,
  });

  await runScoped(
    Effect.gen(function* removeReview() {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(review, { recursive: true });
    })
  );
});
