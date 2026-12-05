import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { globalSettings, harness, present, repo } from "../harness.ts";

test("the root installs one Review context callback that uses the activation's settings", async () => {
  mkdirSync(path.dirname(globalSettings), { recursive: true });
  writeFileSync(globalSettings, JSON.stringify({ mode: "full" }));
  const h = await harness(repo());
  const system: { text: string; type: "text" }[] = [];

  await present(h.hooks["session.context"])({
    agent: "directorate_liaison",
    sessionID: h.S("lead"),
    system,
    tools: {},
  });

  assert.deepEqual(
    system.map(({ text }) => text),
    ["[directorate settings] mode full"]
  );
});
