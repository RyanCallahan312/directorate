import { test } from "bun:test";
import assert from "node:assert/strict";

import { Struct, DateTime, Option, Result } from "effect";

import { Actor } from "../../src/agents/agent.ts";
import {
  adjudicateVerdict,
  currentSeverity,
  decide,
  reopen,
  resolvedTarget,
  unresolved,
  verdictError,
} from "../../src/ledger/decide.ts";
import {
  asEntryId,
  Carried,
  Entry,
  entryIdsIn,
  EntryIdSchema,
  Ledger,
  Note,
  nthEntryId,
  Verdict,
} from "../../src/ledger/entry.ts";
import { SessionIdSchema } from "../../src/platform/host-id.ts";
import { Anchor } from "../../src/seal/region.ts";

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
  assert.ok(reopenedIndirect?.isOpen === true);
  assert.deepEqual(reopenedIndirect.verdicts, []);
  assert.deepEqual(reopenedIndirect.history, twiceDecided.verdicts);
  assert.equal(reopenedIndirect.severity, "blocking");
  assert.equal(next.entryById(unrelated.id), unrelated);
});

test("resolution of a new self-raised entry refuses missing carry before session independence or missing evidence", () => {
  const raised = new Entry(
    Struct.assign(entry("F1"), { raisedBy: compliance })
  );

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

  const stale = new Entry(
    Struct.assign(prior, {
      history: [confirmed],
      staleReason: "source moved",
      status: "open",
    } as const)
  );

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
    Verdict.make(
      Struct.assign(confirmed, {
        evidence: ["src/a.ts:1"],
        verdict: "refuted",
      } as const)
    )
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

  const limit = Note.make(
    Struct.assign(question, { kind: "limit", text: "Only src/" } as const)
  );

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

const lead = Actor.make({
  agent: "directorate_liaison",
  session: SessionIdSchema.make("ses_lead"),
});

const scout = Actor.make({
  agent: "directorate_auditor",
  session: SessionIdSchema.make("ses_scout"),
});

const openEntry = (id: string, o: Partial<Entry> = {}) =>
  Entry.make({
    anchor: Anchor.make({
      endLine: 2,
      line: 2,
      path: "src/math.ts",
      side: "new",
    }),
    consequence: "Infinity",
    createdAt: T0,
    evidence: ["src/math.ts:2"],
    id: EntryIdSchema.make(id),
    kind: "defect",
    lens: "correctness",
    quote: "  return a / b",
    raisedBy: scout,
    severity: "minor",
    status: "open",
    title: `title ${id}`,
    trigger: "b=0",
    verdicts: [],
    ...o,
  });

const duplicateVerdict = (of: string, by: Actor = compliance) =>
  Verdict.make({
    at: T0,
    by,
    evidence: ["a:1"],
    of: EntryIdSchema.make(of),
    rationale: "",
    verdict: "duplicate",
  });

test("verdict rules: lead decides only minor entries by others; refuter decides the rest; authors may withdraw", () => {
  const F1 = openEntry("F1");
  const F2 = openEntry("F2", { severity: "important" });
  const F3 = openEntry("F3", { raisedBy: lead });
  const F4 = openEntry("F4", { status: "refuted" });
  const ledger: Ledger = Ledger.make({ entries: [F1, F2, F3, F4], notes: [] });

  const v = (
    e: Entry,
    by: Actor,
    verdict: Verdict["verdict"],
    extra: Partial<Verdict> = {}
  ) => verdictError(e, by, { evidence: ["a:1"], verdict, ...extra }, ledger);

  const lead2 = Actor.make({
    agent: "directorate_liaison",
    session: SessionIdSchema.make("ses_other"),
  });

  assert.equal(v(F1, lead, "confirmed"), undefined);
  assert.match(
    v(F1, lead, "confirmed", { severity: "important" }) ?? "",
    /only as minor/u
  );
  assert.match(v(F2, lead, "confirmed") ?? "", /needs directorate_compliance/u);
  assert.match(
    v(F2, lead, "refuted") ?? "",
    /needs directorate_compliance/u,
    "lead cannot bury an important entry"
  );
  assert.match(
    v(F2, lead, "duplicate", { of: EntryIdSchema.make("F1") }) ?? "",
    /needs directorate_compliance/u
  );
  assert.equal(v(F2, compliance, "confirmed"), undefined);
  assert.match(
    v(F1, scout, "refuted") ?? "",
    /Only directorate_liaison or directorate_compliance/u
  );
  assert.match(v(F3, lead2, "confirmed") ?? "", /only directorate_compliance/u);
  assert.match(v(F3, lead, "confirmed") ?? "", /raised in this session/u);
  assert.equal(
    v(F3, lead, "refuted"),
    undefined,
    "authors may withdraw their own open entries"
  );
  assert.match(
    v(F4, lead, "confirmed") ?? "",
    /Only directorate_compliance may re-decide/u
  );
  assert.equal(v(F4, compliance, "confirmed"), undefined);
  assert.match(
    v(F1, lead, "duplicate", { of: EntryIdSchema.make("F4") }) ?? "",
    /only of open or confirmed/u
  );
  assert.match(
    verdictError(F1, lead, { evidence: [], verdict: "refuted" }, ledger) ?? "",
    /counterevidence/u
  );
});

test("severity follows the current generation: a reopened upgraded entry still needs the refuter", () => {
  const F1 = openEntry("F1", {
    status: "confirmed",
    verdicts: [
      Verdict.make({
        at: T0,
        by: compliance,
        evidence: ["a:1"],
        rationale: "",
        severity: "blocking",
        verdict: "confirmed",
      }),
    ],
  });

  assert.equal(currentSeverity(F1), "blocking");
  const R1 = reopen(F1, "code changed");
  assert.deepEqual(
    [R1.status, R1.severity, R1.verdicts.length, R1.history?.length],
    ["open", "blocking", 0, 1]
  );
  assert.equal(F1.status, "confirmed", "the earlier entry is unchanged");
  assert.match(
    verdictError(
      R1,
      lead,
      { evidence: ["a:1"], verdict: "confirmed" },
      Ledger.make({ entries: [R1], notes: [] })
    ) ?? "",
    /needs directorate_compliance/u
  );
});

test("duplicates: merged claims never raise a verified severity; orphans stay unresolved", () => {
  const F1 = openEntry("F1", {
    status: "confirmed",
    verdicts: [
      Verdict.make({
        at: T0,
        by: compliance,
        evidence: ["a:1"],
        rationale: "",
        severity: "minor",
        verdict: "confirmed",
      }),
    ],
  });

  const F2 = openEntry("F2", {
    severity: "blocking",
    status: "duplicate",
    verdicts: [duplicateVerdict("F1")],
  });

  const F3 = openEntry("F3", { status: "refuted" });

  const F4 = openEntry("F4", {
    status: "duplicate",
    verdicts: [duplicateVerdict("F3", lead)],
  });

  const ledger: Ledger = Ledger.make({ entries: [F1, F2, F3, F4], notes: [] });
  assert.equal(currentSeverity(F1), "minor");
  assert.deepEqual(
    unresolved(ledger).map((e) => e.id),
    ["F4"]
  );
});

test("lead cannot launder severity through duplicates; refuting a target reopens its duplicates", () => {
  const F1 = openEntry("F1", {
    status: "confirmed",
    verdicts: [
      Verdict.make({
        at: T0,
        by: lead,
        evidence: ["a:1"],
        rationale: "",
        severity: "minor",
        verdict: "confirmed",
      }),
    ],
  });

  const F2 = openEntry("F2", { raisedBy: lead, severity: "blocking" });
  const ledger: Ledger = Ledger.make({ entries: [F1, F2], notes: [] });
  assert.match(
    verdictError(
      F2,
      lead,
      { evidence: ["a:1"], of: EntryIdSchema.make("F1"), verdict: "duplicate" },
      ledger
    ) ?? "",
    /hide the higher claim/u
  );

  const F3 = openEntry("F3", { severity: "important" });

  const F4 = openEntry("F4", {
    status: "duplicate",
    verdicts: [duplicateVerdict("F3")],
  });

  const r = decide(
    Ledger.make({ entries: [F3, F4], notes: [] }),
    Entry.make(Struct.assign(F3, { status: "refuted" } as const))
  );

  assert.deepEqual(r.reopened, ["F4"]);
  assert.deepEqual(
    r.ledger.entries.map((e) => e.status),
    ["refuted", "open"]
  );
  assert.deepEqual(
    decide(
      Ledger.make({ entries: [F3, F4], notes: [] }),
      Entry.make(Struct.assign(F3, { status: "confirmed" } as const))
    ).reopened,
    [],
    "only a refutation reopens them"
  );
});

test("refuting the end of a duplicate chain reopens every duplicate merged into it", () => {
  const F1 = openEntry("F1");

  const F2 = openEntry("F2", {
    status: "duplicate",
    verdicts: [duplicateVerdict("F1")],
  });

  const F3 = openEntry("F3", {
    status: "duplicate",
    verdicts: [duplicateVerdict("F2")],
  });

  const r = decide(
    Ledger.make({ entries: [F1, F2, F3], notes: [] }),
    Entry.make(Struct.assign(F1, { status: "refuted" } as const))
  );

  assert.deepEqual(r.reopened, ["F2", "F3"]);
  assert.deepEqual(
    r.ledger.entries.map((e) => e.status),
    ["refuted", "open", "open"]
  );
  assert.deepEqual(
    r.ledger.entries.slice(1).map((e) => e.history?.map((v) => v.of)),
    [["F1"], ["F2"]],
    "each keeps its duplicate verdict in its history"
  );
});

test("re-check verdicts: only carried entries resolve, only Compliance decides carried verified findings, nobody resolves their own", () => {
  const verified = openEntry("F1", {
    carried: Carried.make({
      id: EntryIdSchema.make("F7"),
      status: "confirmed",
    }),
  });

  const unverified = openEntry("F2", {
    carried: Carried.make({
      id: EntryIdSchema.make("F8"),
      status: "unverified",
    }),
  });

  const own = openEntry("F3", {
    carried: Carried.make({
      id: EntryIdSchema.make("F9"),
      status: "unverified",
    }),
    raisedBy: lead,
  });

  const fresh = openEntry("F4");

  const ledger: Ledger = Ledger.make({
    entries: [verified, unverified, own, fresh],
    notes: [],
  });

  const v = (
    e: Entry,
    by: Actor,
    verdict: Verdict["verdict"],
    evidence = ["a:1"]
  ) => verdictError(e, by, { evidence, verdict }, ledger);

  assert.match(v(fresh, compliance, "resolved") ?? "", /new in this review/u);
  assert.match(
    v(verified, lead, "resolved") ?? "",
    /route it to directorate_compliance/u
  );
  assert.match(
    v(verified, lead, "refuted") ?? "",
    /route it to directorate_compliance/u,
    "the lead cannot drop a verified finding"
  );
  assert.equal(v(verified, compliance, "resolved"), undefined);
  assert.equal(v(verified, compliance, "confirmed"), undefined);
  assert.match(
    v(verified, compliance, "resolved", []) ?? "",
    /lines that fix it/u
  );
  assert.equal(
    v(unverified, lead, "resolved"),
    undefined,
    "minor unverified leads by others follow the usual rules"
  );
  assert.match(
    v(own, lead, "resolved") ?? "",
    /different session must resolve/u
  );
  assert.equal(
    v(own, lead, "refuted"),
    undefined,
    "an unverified lead of one's own may still be withdrawn"
  );
});

test("resolving an entry reopens its duplicates", () => {
  const F1 = openEntry("F1", {
    carried: Carried.make({
      id: EntryIdSchema.make("F1"),
      status: "confirmed",
    }),
  });

  const F2 = openEntry("F2", {
    status: "duplicate",
    verdicts: [duplicateVerdict("F1")],
  });

  const { ledger, reopened } = decide(
    Ledger.make({ entries: [F1, F2], notes: [] }),
    Entry.make(Struct.assign(F1, { status: "resolved" } as const))
  );

  assert.deepEqual(reopened, ["F2"]);
  assert.match(ledger.entries[1]?.staleReason ?? "", /was resolved/u);
});
