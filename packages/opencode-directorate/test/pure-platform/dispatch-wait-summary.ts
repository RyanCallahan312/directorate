import { describe, test } from "bun:test";
import assert from "node:assert/strict";

import { DateTime } from "effect";

import { Actor } from "../../src/agents/agent.ts";
import { Dispatch } from "../../src/dispatch/run.ts";
import type { DispatchStatusSchema } from "../../src/dispatch/run.ts";
import { unroutedLeads } from "../../src/dispatch/wait-summary.ts";
import {
  Entry,
  EntryIdSchema,
  Ledger,
  Verdict,
} from "../../src/ledger/entry.ts";
import { CallIdSchema, SessionIdSchema } from "../../src/platform/host-id.ts";
import { Anchor } from "../../src/seal/region.ts";
import { bareSeal } from "../fixtures.ts";

const T0 = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

const compliance = Actor.make({
  agent: "directorate_compliance",
  session: SessionIdSchema.make("ses_v"),
});

const entry = (id: string, decided = false) =>
  Entry.make({
    anchor: Anchor.make({ endLine: 2, line: 2, path: "src/a.ts", side: "new" }),
    consequence: "c",
    createdAt: T0,
    evidence: ["src/a.ts:2"],
    id: EntryIdSchema.make(id),
    kind: "defect",
    lens: "correctness",
    quote: "export const a = 1",
    raisedBy: Actor.make({
      agent: "directorate_auditor",
      session: SessionIdSchema.make("ses_a"),
    }),
    severity: "important",
    status: decided ? "confirmed" : "open",
    title: `title ${id}`,
    trigger: "t",
    verdicts: decided
      ? [
          Verdict.make({
            at: T0,
            by: compliance,
            evidence: ["src/a.ts:2"],
            rationale: "r",
            verdict: "confirmed",
          }),
        ]
      : [],
  });

const run = (
  call: string,
  agent: "directorate_auditor" | "directorate_compliance",
  status: typeof DispatchStatusSchema.Type,
  entries: string
) =>
  Dispatch.make({
    agent,
    call: CallIdSchema.make(call),
    prompt: `seal: x\nentries: [${entries}]`,
    startedAt: T0,
    status,
  });

/** The ids `unroutedLeads` offers for streamed lead F1 (open unless `decided`) after `children` ran. */
const offered = (children: Dispatch[], decided = false) =>
  unroutedLeads(
    bareSeal({ children, leads: [EntryIdSchema.make("F1")] }),
    Ledger.make({ entries: [entry("F1", decided), entry("F2")], notes: [] })
  ).map((e) => e.id);

describe("unroutedLeads", () => {
  test("a streamed lead no run names", () => {
    assert.deepEqual(offered([]), ["F1"]);
  });

  test("a lead named only in an Auditor's prompt", () => {
    assert.deepEqual(
      offered([run("c1", "directorate_auditor", "running", "F1")]),
      ["F1"]
    );
  });

  test("a lead a running Compliance run verifies", () => {
    assert.deepEqual(
      offered([run("c1", "directorate_compliance", "running", "F1")]),
      []
    );
  });

  test("a lead a completed Compliance run left open", () => {
    assert.deepEqual(
      offered([run("c1", "directorate_compliance", "completed", "F1")]),
      []
    );
  });

  test("a lead whose only Compliance run failed", () => {
    assert.deepEqual(
      offered([run("c1", "directorate_compliance", "failed", "F1")]),
      ["F1"]
    );
  });

  test("a lead a failed Compliance run named and a later one verifies", () => {
    assert.deepEqual(
      offered([
        run("c1", "directorate_compliance", "failed", "F1"),
        run("c2", "directorate_compliance", "launching", "F1"),
      ]),
      []
    );
  });

  test("a decided lead whose Compliance run then failed", () => {
    assert.deepEqual(
      offered([run("c1", "directorate_compliance", "failed", "F1")], true),
      []
    );
  });

  test("an open entry that was never streamed", () => {
    assert.deepEqual(
      unroutedLeads(
        bareSeal({}),
        Ledger.make({ entries: [entry("F2")], notes: [] })
      ),
      []
    );
  });
});
