import assert from "node:assert/strict";
import { test } from "node:test";

import { DateTime, Option, Result } from "effect";

import { Actor } from "../src/feature/agents/agent.ts";
import {
  adjudicateVerdict,
  resolvedTarget,
  unresolved,
} from "../src/feature/ledger/decide.ts";
import {
  asEntryId,
  Entry,
  entryIdsIn,
  EntryIdSchema,
  Ledger,
  Note,
  nthEntryId,
  Verdict,
} from "../src/feature/ledger/entry.ts";
import { SessionIdSchema } from "../src/platform/host-id.ts";
import { Anchor } from "../src/seal/region.ts";

const T0 = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

const compliance = Actor.make({
  agent: "directorate_compliance",
  session: SessionIdSchema.make("ses_c"),
});

const entry = (id: string, of?: string) =>
  Entry.make({
    anchor: Anchor.make({ endLine: 1, line: 1, path: "src/a.ts", side: "new" }),
    consequence: "c",
    createdAt: T0,
    evidence: ["src/a.ts:1"],
    id: EntryIdSchema.make(id),
    kind: "defect",
    lens: "correctness",
    quote: "q",
    raisedBy: Actor.make({
      agent: "directorate_auditor",
      session: SessionIdSchema.make("ses_a"),
    }),
    severity: "minor",
    status: of === undefined ? "confirmed" : "duplicate",
    title: id,
    trigger: "x",
    verdicts:
      of === undefined
        ? []
        : [
            Verdict.make({
              at: T0,
              by: compliance,
              evidence: ["src/a.ts:1"],
              of: EntryIdSchema.make(of),
              rationale: "same",
              verdict: "duplicate",
            }),
          ],
  });

test("resolvedTarget: follows a chain to its root, and is undefined for a cycle or a missing target", () => {
  const ledger = Ledger.make({
    entries: [
      entry("F1"),
      entry("F2", "F1"),
      entry("F3", "F2"),
      entry("F4", "F5"),
      entry("F5", "F4"),
      entry("F6", "F9"),
      entry("F7", "F6"),
    ],
    notes: [],
  });

  const cases = [
    ["F1", "F1", "a non-duplicate is its own root"],
    ["F2", "F1", "a direct duplicate"],
    ["F3", "F1", "a chain"],
    ["F4", undefined, "a two-entry cycle"],
    ["F5", undefined, "the cycle's other end"],
    ["F6", undefined, "a target that does not exist"],
    ["F7", undefined, "a chain ending at a missing target"],
  ] as const;

  for (const [id, root, name] of cases) {
    const e = ledger.entryById(EntryIdSchema.make(id));
    assert.ok(e);
    assert.equal(resolvedTarget(ledger, e)?.id, root, name);
  }

  // Duplicates with no confirmed root stay unresolved.
  assert.deepEqual(
    unresolved(ledger).map((e) => e.id),
    ["F4", "F5", "F6", "F7"]
  );
});

test("resolving a root reopens all latest-edge descendants as one verification generation", () => {
  const root = entry("F1");
  const direct = entry("F2", "F1");
  const indirect = entry("F3", "F4");
  const unrelated = entry("F4");

  const verdict = (kind: "confirmed" | "duplicate" | "resolved") =>
    Verdict.make({
      at: T0,
      by: compliance,
      evidence: ["src/a.ts:1"],
      of: kind === "duplicate" ? direct.id : undefined,
      rationale: kind,
      severity: kind === "confirmed" ? "blocking" : undefined,
      verdict: kind,
    });

  const twiceDecided = indirect
    .decided(verdict("confirmed"))
    .decided(verdict("duplicate"));

  const ledger = Ledger.make({
    entries: [root, direct, twiceDecided, unrelated],
    notes: [],
  });

  const { ledger: next, reopened } = ledger.recordDecision(
    root.decided(verdict("resolved"))
  );

  assert.deepEqual(reopened, ["F2", "F3"]);
  const reopenedIndirect = next.entryById(indirect.id);
  assert.ok(reopenedIndirect?.isOpen);
  assert.deepEqual(reopenedIndirect.verdicts, []);
  assert.deepEqual(reopenedIndirect.history, twiceDecided.verdicts);
  assert.equal(reopenedIndirect.severity, "blocking");
  assert.equal(next.entryById(unrelated.id), unrelated);
});

test("resolution of a new self-raised entry refuses missing carry before session independence or missing evidence", () => {
  const raised = new Entry({ ...entry("F1"), raisedBy: compliance });
  const ledger = Ledger.make({ entries: [raised], notes: [] });

  const decision = adjudicateVerdict(
    raised,
    compliance,
    { evidence: [], verdict: "resolved" },
    ledger
  );

  assert.ok(Result.isFailure(decision));
  assert.equal(
    decision.failure.message,
    "F1 is new in this review; resolved applies only to findings carried from the review this one re-checks. Refute it instead if it does not hold."
  );
});

test("recording a verdict clears stale text while a supplied verified anchor and quote replace only the active pin", () => {
  const prior = entry("F1");

  const confirmed = Verdict.make({
    at: T0,
    by: compliance,
    evidence: ["src/b.ts:2"],
    rationale: "verified",
    severity: "important",
    verdict: "confirmed",
  });

  const stale = new Entry({
    ...prior,
    history: [confirmed],
    staleReason: "source moved",
    status: "open",
  });

  const pin = {
    anchor: Anchor.make({ endLine: 2, line: 2, path: "src/b.ts", side: "new" }),
    quote: "new pin",
  };

  const next = stale.decided(confirmed, pin);
  assert.equal(next.staleReason, undefined);
  assert.deepEqual(next.anchor, pin.anchor);
  assert.equal(next.quote, pin.quote);
  assert.deepEqual(next.history, [confirmed]);
  assert.deepEqual(next.verdicts, [confirmed]);

  const refuted = stale.decided(
    Verdict.make({ ...confirmed, evidence: ["src/a.ts:1"], verdict: "refuted" })
  );

  assert.equal(refuted.staleReason, undefined);
  assert.equal(refuted.anchor, prior.anchor);
  assert.equal(refuted.quote, prior.quote);
});

test("entry IDs share one grammar but text extraction accepts only complete references in encounter order", () => {
  assert.equal(nthEntryId(12), "F12");
  assert.equal(Option.getOrUndefined(asEntryId("F12")), "F12");

  for (const invalid of ["F0", "F01", "preF12", "F12post", " F12"]) {
    assert.ok(Option.isNone(asEntryId(invalid)), invalid);
  }

  assert.deepEqual(entryIdsIn("F12, F2, preF3 F4post F01 F12."), [
    "F12",
    "F2",
    "F12",
  ]);
});

test("carry keeps prior ID and report status separate from the next entry status", () => {
  const prior = entry("F4");
  const nextId = nthEntryId(1);

  for (const priorStatus of ["confirmed", "unverified"] as const) {
    const next = prior.carriedAs(nextId, priorStatus);
    assert.equal(next.id, nextId);
    assert.equal(next.status, prior.status);
    assert.equal(next.carried?.id, prior.id);
    assert.equal(next.carried?.status, priorStatus);
    assert.equal(next.carried?.wasVerified, priorStatus === "confirmed");
  }
});

test("filing entries and noting questions append only to their own ordered lists", () => {
  const first = entry("F1");
  const second = entry("F2");

  const question = Note.make({
    at: T0,
    by: compliance,
    kind: "unanswered",
    text: "What is missing?",
  });

  const limit = Note.make({ ...question, kind: "limit", text: "Only src/" });

  const ledger = Ledger.make({ entries: [first], notes: [question] });
  assert.equal(ledger.nextEntryId, second.id);

  const filed = ledger.filed(second);
  assert.equal(filed.nextEntryId, nthEntryId(3));
  assert.deepEqual(filed.entries, [first, second]);
  assert.deepEqual(filed.notes, [question]);

  const noted = filed.noted(limit);
  assert.deepEqual(noted.notes, [question, limit]);
  assert.deepEqual(noted.entries, filed.entries);
});
