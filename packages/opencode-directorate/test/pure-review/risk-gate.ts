import { describe, test } from "bun:test";
import assert from "node:assert/strict";

import { Struct, DateTime, Option, Result } from "effect";

import { Actor } from "../../src/agents/agent.ts";
import { admission, EntryRejected, riskCardOf } from "../../src/ledger/add.ts";
import { unresolved } from "../../src/ledger/decide.ts";
import {
  BlastRadiusSchema,
  Entry,
  EntryIdSchema,
  ImpactClassSchema,
  KindSchema,
  Ledger,
  RiskCard,
  TriggerRealismSchema,
  Verdict,
} from "../../src/ledger/entry.ts";
import {
  admitCandidate,
  GateDecisionSchema,
  riskGate,
  streamsToCompliance,
} from "../../src/ledger/risk-gate.ts";
import type { GateDecision } from "../../src/ledger/risk-gate.ts";
import { SessionIdSchema } from "../../src/platform/host-id.ts";
import { assess } from "../../src/report/directive.ts";
import { renderReport } from "../../src/report/render.ts";
import type { Mode } from "../../src/review/request.ts";
import { ModeSchema } from "../../src/review/request.ts";
import { Anchor } from "../../src/seal/region.ts";
import { bareSeal } from "../fixtures.ts";

const T0 = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

const auditor = (session: string) =>
  Actor.make({
    agent: "directorate_auditor",
    session: SessionIdSchema.make(session),
  });

const empty = Ledger.make({ entries: [], notes: [] });

const candidate = (
  id: string,
  risk: RiskCard | undefined,
  o: { line?: number; session?: string; side?: "new" | "old" } = {}
) =>
  Entry.make({
    anchor: Anchor.make({
      endLine: o.line ?? 4,
      line: o.line ?? 4,
      path: "src/auth.ts",
      side: o.side ?? "new",
    }),
    consequence: "c",
    createdAt: T0,
    evidence: ["src/auth.ts:4"],
    id: EntryIdSchema.make(id),
    kind: "defect",
    lens: "correctness",
    quote: "q",
    raisedBy: auditor(o.session ?? "ses_a"),
    risk,
    severity: "important",
    status: "open",
    title: `title ${id}`,
    trigger: "t",
    verdicts: [],
  });

const card = (
  impact: typeof ImpactClassSchema.Type,
  triggerRealism: typeof TriggerRealismSchema.Type,
  rootCause?: string
) =>
  RiskCard.make({ blastRadius: "module", impact, rootCause, triggerRealism });

const route = (decision: GateDecision) =>
  GateDecisionSchema.match(decision, {
    Advise: () => "advise",
    Drop: () => "drop",
    Merge: ({ of }) => `merge ${of}`,
    Verify: () => "verify",
  });

const EXPECTED: Record<
  Mode,
  Record<
    typeof ImpactClassSchema.Type,
    Record<typeof TriggerRealismSchema.Type, string>
  >
> = {
  standard: {
    "broken-today": {
      "boundary-input": "verify",
      hypothetical: "drop",
      "proven-caller": "verify",
    },
    maintainability: {
      "boundary-input": "advise",
      hypothetical: "drop",
      "proven-caller": "advise",
    },
    "regression-risk": {
      "boundary-input": "advise",
      hypothetical: "drop",
      "proven-caller": "verify",
    },
  },
  iterate: {
    "broken-today": {
      "boundary-input": "verify",
      hypothetical: "drop",
      "proven-caller": "verify",
    },
    maintainability: {
      "boundary-input": "drop",
      hypothetical: "drop",
      "proven-caller": "drop",
    },
    "regression-risk": {
      "boundary-input": "advise",
      hypothetical: "drop",
      "proven-caller": "verify",
    },
  },
  "deep-audit": {
    "broken-today": {
      "boundary-input": "verify",
      hypothetical: "advise",
      "proven-caller": "verify",
    },
    maintainability: {
      "boundary-input": "advise",
      hypothetical: "advise",
      "proven-caller": "advise",
    },
    "regression-risk": {
      "boundary-input": "advise",
      hypothetical: "advise",
      "proven-caller": "verify",
    },
  },
};

test("entry kinds: only a defect bears the verdict; test gaps and quality items are advisory", () => {
  const uncarded = candidate("F1", undefined);

  assert.deepEqual(
    Object.fromEntries(
      KindSchema.literals.map((kind) => [
        kind,
        new Entry(Struct.assign(uncarded, { kind })).isAdvisory,
      ])
    ),
    { defect: false, quality: true, "test-gap": true }
  );
});

test("risk gate: every mode × impact × trigger realism routes to the expected bar", () => {
  for (const mode of ModeSchema.literals) {
    for (const impact of ImpactClassSchema.literals) {
      for (const realism of TriggerRealismSchema.literals) {
        const risk = card(impact, realism);
        const decision = route(riskGate(mode, empty, candidate("F1", risk)));

        assert.equal(
          decision,
          EXPECTED[mode][impact][realism],
          `${mode} ${impact} ${realism}`
        );
        // Advise and Drop happen exactly for cards below the verification bar.
        assert.equal(decision === "verify", !risk.isAdvisory);
      }
    }
  }
});

test("risk gate: the blast radius never changes the route, and a candidate without a card goes to Compliance", () => {
  for (const blastRadius of BlastRadiusSchema.literals) {
    const risk = RiskCard.make({
      blastRadius,
      impact: "regression-risk",
      triggerRealism: "boundary-input",
    });

    assert.equal(
      route(riskGate("standard", empty, candidate("F1", risk))),
      "advise"
    );
  }

  for (const mode of ModeSchema.literals) {
    assert.equal(
      route(riskGate(mode, empty, candidate("F1", undefined))),
      "verify"
    );
  }
});

test("risk gate: identical file, anchor, and root cause merge across workers; any difference keeps both", () => {
  const first = candidate(
    "F1",
    card("broken-today", "proven-caller", "Missing tenant filter")
  );

  const ledger = admitCandidate(
    empty,
    first,
    riskGate("standard", empty, first)
  );

  const twin = candidate(
    "F2",
    card("broken-today", "boundary-input", "  missing   TENANT filter "),
    { session: "ses_b" }
  );

  assert.equal(route(riskGate("standard", ledger, twin)), "merge F1");

  const variants = [
    candidate(
      "F2",
      card("broken-today", "proven-caller", "Missing tenant filter"),
      {
        line: 5,
      }
    ),
    candidate(
      "F2",
      card("broken-today", "proven-caller", "Missing tenant filter"),
      {
        side: "old",
      }
    ),
    candidate("F2", card("broken-today", "proven-caller", "Unchecked role")),
    candidate("F2", card("broken-today", "proven-caller")),
    candidate("F2", undefined),
  ];

  for (const variant of variants) {
    assert.equal(route(riskGate("standard", ledger, variant)), "verify");
  }

  const refuted = ledger.withEntries([
    first.decided(
      Verdict.make({
        at: T0,
        by: Actor.make({
          agent: "directorate_compliance",
          session: SessionIdSchema.make("ses_c"),
        }),
        evidence: ["src/auth.ts:2"],
        rationale: "guarded",
        verdict: "refuted",
      })
    ),
  ]);

  assert.equal(
    route(riskGate("standard", refuted, twin)),
    "verify",
    "a refuted entry is not a merge target"
  );
});

test("risk gate: a merged candidate is filed as a duplicate that its root's decision settles", () => {
  const first = candidate(
    "F1",
    card("broken-today", "proven-caller", "missing tenant filter")
  );

  const twin = candidate(
    "F2",
    card("broken-today", "proven-caller", "missing tenant filter"),
    { session: "ses_b" }
  );

  const once = admitCandidate(empty, first, riskGate("standard", empty, first));
  const both = admitCandidate(once, twin, riskGate("standard", once, twin));
  const merged = both.entryById(EntryIdSchema.make("F2"));

  assert.equal(merged?.status, "duplicate");
  assert.equal(merged?.latestDuplicateTarget, "F1");
  assert.deepEqual(
    unresolved(both).map((e) => e.id),
    ["F1", "F2"]
  );
});

test("risk gate: a dropped candidate leaves the ledger unchanged", () => {
  const dropped = candidate("F1", card("broken-today", "hypothetical"));
  const decision = riskGate("standard", empty, dropped);

  assert.equal(route(decision), "drop");
  assert.deepEqual(
    decision,
    GateDecisionSchema.cases.Drop.make({
      reason: "hypothetical trigger: below the standard risk bar",
    })
  );
  assert.equal(admitCandidate(empty, dropped, decision), empty);
});

test("risk gate: advised entries skip Compliance, render as unverified Advisory Notes, and never make the Directive partial", () => {
  const advised = candidate("F1", card("regression-risk", "boundary-input"));

  const ledger = admitCandidate(
    empty,
    advised,
    riskGate("standard", empty, advised)
  );

  const seal = bareSeal({ createdAt: T0, deadline: T0 });

  assert.deepEqual(unresolved(ledger), []);
  assert.deepEqual(
    ledger.gateAdvised.map((e) => e.id),
    ["F1"]
  );

  const directive = assess(seal, ledger, {}, "normal");
  assert.equal(directive.status, "complete");

  const md = renderReport({ ledger, seal, ...decision(directive) });
  assert.match(md, /<Approved\/Tolerated> — No Anomalies Verified/u);
  assert.match(
    md,
    / 0 verified, 1 advisory, 0 refuted, 0 merged, 0 unverified/u
  );
  assert.match(
    md,
    /^A1\. \*\*\[Important\] title F1\*\* — `src\/auth\.ts:4` · defect · correctness · unverified$/mu
  );
  assert.match(
    md,
    /raised by directorate_auditor, routed past Compliance by its risk card$/mu
  );
  assert.doesNotMatch(md, /### Unverified Leads/u);
});

test("risk gate: only iterate streams, and only a broken-today card bound for Compliance", () => {
  const streamed = ModeSchema.literals.flatMap((mode) =>
    ImpactClassSchema.literals.flatMap((impact) =>
      TriggerRealismSchema.literals.flatMap((realism) => {
        const entry = candidate("F1", card(impact, realism));

        return streamsToCompliance(mode, entry, riskGate(mode, empty, entry))
          ? [`${mode}:${impact}:${realism}`]
          : [];
      })
    )
  );

  assert.deepEqual(streamed, [
    "iterate:broken-today:proven-caller",
    "iterate:broken-today:boundary-input",
  ]);

  const uncarded = candidate("F2", undefined);

  assert.equal(
    streamsToCompliance(
      "iterate",
      uncarded,
      riskGate("iterate", empty, uncarded)
    ),
    false,
    "a candidate without a risk card is verified, not streamed"
  );

  const root = candidate("F3", card("broken-today", "proven-caller", "same"));
  const twin = candidate("F4", card("broken-today", "proven-caller", "same"));
  const filed = admitCandidate(empty, root, riskGate("iterate", empty, root));

  assert.equal(
    streamsToCompliance("iterate", twin, riskGate("iterate", filed, twin)),
    false,
    "a merged duplicate is settled by its root's decision, not streamed again"
  );
});

const PARTIAL = new EntryRejected({
  reason:
    "a risk card needs impact, trigger_realism, and blast_radius together; pass all three or none.",
});

describe("riskCardOf", () => {
  test("no card field", () => {
    assert.deepEqual(riskCardOf({}), Result.succeed(Option.none()));
  });

  test("impact, trigger_realism, and blast_radius", () => {
    assert.deepEqual(
      riskCardOf({
        blast_radius: "module",
        impact: "broken-today",
        trigger_realism: "proven-caller",
      }),
      Result.succeed(
        Option.some(
          RiskCard.make({
            blastRadius: "module",
            impact: "broken-today",
            rootCause: undefined,
            triggerRealism: "proven-caller",
          })
        )
      )
    );
  });

  test("a full card with a root cause", () => {
    assert.deepEqual(
      riskCardOf({
        blast_radius: "local",
        impact: "maintainability",
        root_cause: "Unchecked divisor",
        trigger_realism: "hypothetical",
      }),
      Result.succeed(
        Option.some(
          RiskCard.make({
            blastRadius: "local",
            impact: "maintainability",
            rootCause: "Unchecked divisor",
            triggerRealism: "hypothetical",
          })
        )
      )
    );
  });

  test("impact alone", () => {
    assert.deepEqual(
      riskCardOf({ impact: "broken-today" }),
      Result.fail(PARTIAL)
    );
  });

  test("two of the three, with a root cause", () => {
    assert.deepEqual(
      riskCardOf({
        blast_radius: "module",
        root_cause: "Unchecked divisor",
        trigger_realism: "proven-caller",
      }),
      Result.fail(PARTIAL)
    );
  });

  test("a root cause alone", () => {
    assert.deepEqual(
      riskCardOf({ root_cause: "Unchecked divisor" }),
      Result.fail(
        new EntryRejected({
          reason:
            "root_cause belongs to a risk card: pass it with impact, trigger_realism, and blast_radius, or leave it out.",
        })
      )
    );
  });
});

/** A review in `mode` that has streamed F1. */
const streaming = (mode: Mode) =>
  bareSeal({ leads: [EntryIdSchema.make("F1")], mode });

const broken = candidate("F2", card("broken-today", "proven-caller"));

describe("admission", () => {
  test("a candidate bound for Compliance", () => {
    assert.deepEqual(
      admission(
        streaming("standard"),
        broken,
        GateDecisionSchema.cases.Verify.make({})
      ),
      { leads: Option.none(), receipt: "Recorded F2 (open)." }
    );
  });

  test("a broken-today candidate iterate streams", () => {
    assert.deepEqual(
      admission(
        streaming("iterate"),
        broken,
        GateDecisionSchema.cases.Verify.make({})
      ),
      {
        leads: Option.some({ leads: ["F1", "F2"] }),
        receipt:
          "Recorded F2 (open). Streamed to Compliance as a broken-today lead: it is verified while you keep investigating.",
      }
    );
  });

  test("a candidate advised past Compliance", () => {
    assert.deepEqual(
      admission(
        streaming("standard"),
        broken,
        GateDecisionSchema.cases.Advise.make({
          reason: "regression risk without a proven caller",
        })
      ),
      {
        leads: Option.none(),
        receipt:
          "Recorded F2 (open, advisory: regression risk without a proven caller). It renders as an Advisory Note and needs no Compliance decision.",
      }
    );
  });

  test("a candidate merged into its twin", () => {
    assert.deepEqual(
      admission(
        streaming("iterate"),
        broken,
        GateDecisionSchema.cases.Merge.make({ of: EntryIdSchema.make("F1") })
      ),
      {
        leads: Option.none(),
        receipt:
          "Recorded F2 as a duplicate of F1 (same file, anchor, and root cause); deciding F1 decides it.",
      }
    );
  });
});

const decision = ({ reasons, status }: ReturnType<typeof assess>) => ({
  reasons,
  status,
});

test("a maintainability note cannot absorb a concrete defect at the same anchor", () => {
  const advice = card("maintainability", "proven-caller", "tenant filter");
  const defect = card("broken-today", "proven-caller", "tenant filter");

  for (const [first, second] of [
    [advice, defect],
    [defect, advice],
  ] as const) {
    const root = candidate("F1", first);
    const other = candidate("F2", second);

    const ledger = admitCandidate(
      empty,
      root,
      riskGate("standard", empty, root)
    );

    const result = admitCandidate(
      ledger,
      other,
      riskGate("standard", ledger, other)
    );

    assert.equal(result.gateAdvised.length, 0);
    const [rootEntry, otherEntry] = result.entries;

    assert.ok(rootEntry && otherEntry);
    assert.equal(
      result.duplicateRoot(rootEntry),
      result.duplicateRoot(otherEntry)
    );
    assert.deepEqual(
      result
        .unresolvedEntries()
        .filter((e) => e.isOpen)
        .map((e) => e.risk?.impact),
      ["broken-today"]
    );
  }
});
