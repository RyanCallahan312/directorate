import { test } from "bun:test";
// Warm specialist launches through the plugin: seeded children of the Liaison, released when the review is filed.
import assert from "node:assert/strict";

import { BRIEF_HEADING } from "../../src/review/brief.ts";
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
import { add } from "../plugin-support.ts";

const PEER = "Peer-only division finding";

const briefs = (text: string) => text.split(BRIEF_HEADING).length - 1;

test("[case:prep-fork-plugin] a seeding host runs each fresh Auditor in a seeded child of the Liaison, and filing the review removes every fork no run claimed", async () => {
  testWorld().seeding.enabled = true;

  const h = await harness(repo());

  const { content } = await h.call("directorate_seal", {
    intent: { goal: "safe division", request: "Review the division helper" },
    mode: "standard",
    target: { kind: "local" },
  });

  const seal = sealOf(content);

  await h.call(
    "directorate_ledger_add",
    add(seal, { title: PEER }),
    "directorate_auditor",
    "peer"
  );
  await settled();

  const launched = async (call: string, agent: string, prompt: string) => {
    const event: ToolBeforeEvent = {
      agent: "directorate_liaison",
      id: call,
      input: { agent, description: call, prompt },
      sessionID: h.S("lead"),
      tool: "subagent",
    };

    await present(h.hooks["tool.execute.before"])(event);

    const input = present(event.input);
    const session = input.sessionID;

    const history = h.synthetics
      .filter((s) => s.sessionID === session)
      .map((s) => s.text);

    return {
      history,
      seen: [...history, String(input.prompt)].join("\n"),
      session,
    };
  };

  const first = await launched(
    "c1",
    "directorate_auditor",
    `lens: correctness\nseal: ${seal}\nquestion: q-correctness`
  );

  const second = await launched(
    "c2",
    "directorate_auditor",
    `lens: security\nseal: ${seal}\nquestion: q-security`
  );

  const compliance = await launched(
    "c3",
    "directorate_compliance",
    `seal: ${seal}\nmode: standard\nentries: F1`
  );

  assert.match(compliance.seen, /Verification call: c3/u);
  const { created } = testWorld().seeding;

  assert.deepEqual(
    [first.session, second.session, compliance.session],
    [...created.map((c) => c.id), undefined],
    "each Auditor launch continues its own seeded session; Compliance starts cold"
  );
  assert.ok(created.every((c) => c.parentID === h.S("lead")));
  assert.equal(first.history.length, 1);
  assert.deepEqual(first.history, second.history, "the forks share one prefix");
  assert.deepEqual(
    [first, second, compliance].map((l) => [
      briefs(l.seen),
      l.seen.includes(PEER),
    ]),
    [
      [1, false],
      [1, false],
      [1, false],
    ],
    "[assert:brief-once] every worker sees the brief exactly once across its history and assignment, and no peer entry"
  );

  const report = async () =>
    await h
      .call("directorate_report", { seal })
      .then((reply) => reply.content)
      .catch(String);

  // Coverage, the running workers, then the unverified peer entry push back once each before the review files.
  await report();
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
