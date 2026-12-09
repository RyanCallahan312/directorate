import { test } from "bun:test";
// Warm specialist launches through the plugin: seeded children of the Liaison, released when the review is filed.
import assert from "node:assert/strict";

import {
  harness,
  present,
  repo,
  sealOf,
  settled,
  testWorld,
} from "../harness.ts";
import type { ToolBeforeEvent } from "../harness.ts";
import { testSignal } from "../logs.ts";

test("[case:prep-fork-plugin] a seeding host runs each fresh Auditor in a seeded child of the Liaison, and filing the review removes every fork no run claimed", async () => {
  testWorld().seeding.enabled = true;

  const h = await harness(repo());

  const { content } = await h.call("directorate_seal", {
    intent: { goal: "safe division", request: "Review the division helper" },
    mode: "standard",
    target: { kind: "local" },
  });

  const seal = sealOf(content);

  const launched = async (call: string, lens: string) => {
    const event: ToolBeforeEvent = {
      agent: "directorate_liaison",
      id: call,
      input: {
        agent: "directorate_auditor",
        description: lens,
        prompt: `lens: ${lens}\nseal: x\nquestion: q-${lens}`,
      },
      sessionID: h.S("lead"),
      tool: "subagent",
    };

    await present(h.hooks["tool.execute.before"])(event);

    return event.input;
  };

  const first = await launched("c1", "correctness");
  const second = await launched("c2", "security");
  const { created } = testWorld().seeding;

  assert.deepEqual(
    [first?.["sessionID"], second?.["sessionID"]],
    created.map((c) => c.id),
    "each launch continues its own seeded session"
  );
  assert.ok(created.every((c) => c.parentID === h.S("lead")));

  const prefixes = h.synthetics.filter((s) =>
    created.some((c) => c.id === s.sessionID)
  );

  assert.equal(prefixes.length, 2);
  assert.equal(
    prefixes[0]?.text,
    prefixes[1]?.text,
    "the forks share one prefix"
  );
  assert.match(
    prefixes[0]?.text ?? "",
    /\[intent brief · read-only · frozen at sealing\]/u
  );

  const report = () =>
    h
      .call("directorate_report", { seal })
      .then((reply) => reply.content)
      .catch(String);

  // Coverage, then the running Auditors, push back once each before the review files.
  await report();
  await report();

  assert.match(await report(), /<directorate-directive seal=/u);
  await settled(undefined, testSignal());

  assert.deepEqual(
    testWorld().seeding.removed.toSorted(),
    created.map((c) => c.id).toSorted(),
    "[assert:report-releases-forks] the filed review's epilogue removes the forks no run claimed"
  );
});
