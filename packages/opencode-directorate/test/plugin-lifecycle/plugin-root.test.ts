import { test } from "bun:test";
import assert from "node:assert/strict";

import { globalSettings, harness, present, repo } from "../harness.ts";

test("the root installs one Review context callback that uses the activation's settings", async () => {
  await Bun.write(globalSettings, JSON.stringify({ mode: "full" }), {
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

  assert.deepEqual(
    system.map(({ text }) => text),
    ["[directorate settings] mode full"]
  );
});
