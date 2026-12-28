import { test } from "bun:test";
import assert from "node:assert/strict";

import { Struct, DateTime } from "effect";

import { Actor } from "../../src/agents/agent.ts";
import { failedDispatches } from "../../src/dispatch/obligations.ts";
import { Dispatch } from "../../src/dispatch/run.ts";
import type { TerminalStatus } from "../../src/dispatch/run.ts";
import {
  Carried,
  Entry,
  EntryIdSchema,
  Ledger,
  Note,
  RiskCard,
  Verdict,
} from "../../src/ledger/entry.ts";
import type { VerdictKindSchema } from "../../src/ledger/entry.ts";
import { CallIdSchema, SessionIdSchema } from "../../src/platform/host-id.ts";
import { assess, Directive } from "../../src/report/directive.ts";
import { renderReport } from "../../src/report/render.ts";
import type { Mode } from "../../src/review/request.ts";
import {
  OUTPUT_MAX_BYTES,
  OUTPUT_MAX_LINES,
} from "../../src/seal/page-budget.ts";
import { Seal } from "../../src/seal/record.ts";
import { Anchor, Region } from "../../src/seal/region.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { bareSeal, emptyLedger } from "../fixtures.ts";

const T0 = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

const lead = Actor.make({
  agent: "directorate_liaison",
  session: SessionIdSchema.make("ses_lead"),
});

const scout = Actor.make({
  agent: "directorate_auditor",
  session: SessionIdSchema.make("ses_scout"),
});

const compliance = Actor.make({
  agent: "directorate_compliance",
  session: SessionIdSchema.make("ses_c"),
});

test("Outside Containment includes limits and unanswered notes but not assumptions or answered notes", () => {
  const ledger = Ledger.make({
    entries: [],
    notes: [
      Note.make({ at: T0, by: lead, kind: "limit", text: "plain limit" }),
      Note.make({
        at: T0,
        by: lead,
        kind: "unanswered",
        text: "open question",
      }),
      Note.make({
        at: T0,
        by: lead,
        kind: "assumption",
        text: "an assumption",
      }),
      Note.make({ at: T0, by: lead, kind: "answered", text: "done question" }),
    ],
  });

  const md = Directive.make({ reasons: [], status: "partial" }).markdown({
    ledger,
    seal: bareSeal({}),
  });

  const outside = md
    .split("### Outside Containment (Not Reviewed)\n")[1]
    ?.split("\n### ")[0];

  assert.equal(
    outside?.trim(),
    "- Limit: plain limit\n- Unanswered question: open question"
  );
  assert.match(md, /### Recorded Assumptions\n- an assumption/u);
  assert.doesNotMatch(md, /done question/u);
});

const fileRegion = (id: string, file: string, fields: Partial<Region> = {}) =>
  Region.make({
    file,
    id,
    newEnd: 3,
    newStart: 1,
    patchEnd: 4,
    patchStart: 2,
    readBy: [],
    ...fields,
  });

test("Outside Containment tells inherited and context-limited regions apart from unread ones", () => {
  const origin = SealIdSchema.make("directorate-20251231000000-eeeeee");

  const md = Directive.make({ reasons: [], status: "partial" }).markdown({
    ledger: emptyLedger,
    seal: bareSeal({
      recheckOf: origin,
      regions: [
        fileRegion("R1", "src/kept.ts", {
          inherited: origin,
          ownerRead: true,
          readBy: ["owner"],
        }),
        fileRegion("R2", "src/kept.ts", {
          inherited: origin,
          ownerRead: true,
          readBy: ["owner"],
        }),
        fileRegion("R3", "src/long.ts", { offsets: { owner: 40 } }),
        fileRegion("R4", "src/new.ts"),
        fileRegion("R5", "src/fresh.ts", {
          ownerRead: true,
          readBy: ["owner"],
        }),
      ],
    }),
  });

  const outside = md
    .split("### Outside Containment (Not Reviewed)\n")[1]
    ?.split("\n\n")[0];

  assert.equal(
    outside?.trim(),
    [
      "- `src/new.ts` lines 1-3: not read",
      "- `src/long.ts` lines 1-3: partially read (context-limited)",
      `- Inherited from \`${origin}\` without re-reading (unchanged since): 2 regions in \`src/kept.ts\``,
    ].join("\n")
  );
});

const decided = (
  id: string,
  verdict: typeof VerdictKindSchema.Type,
  o: { carried?: Carried; evidence?: string[]; severity?: "important" } = {}
) =>
  Entry.make({
    anchor: Anchor.make({ endLine: 2, line: 2, path: "src/a.ts", side: "new" }),
    carried: o.carried,
    consequence: "crash",
    createdAt: T0,
    evidence: ["src/a.ts:2"],
    id: EntryIdSchema.make(id),
    kind: "defect",
    lens: "correctness",
    quote: "q",
    raisedBy: scout,
    severity: o.severity ?? "minor",
    status: verdict,
    title: `title ${id}`,
    trigger: "x",
    verdicts: [
      Verdict.make({
        at: T0,
        by: compliance,
        evidence: o.evidence ?? ["src/a.ts:1"],
        rationale: "because",
        verdict,
      }),
    ],
  });

test("render: carried findings previously unverified, recorded assumptions, and unverified freshness", () => {
  const ledger = Ledger.make({
    entries: [
      decided("F1", "confirmed", {
        carried: Carried.make({
          id: EntryIdSchema.make("F7"),
          status: "unverified",
        }),
      }),
      decided("F2", "resolved", {
        carried: Carried.make({
          id: EntryIdSchema.make("F8"),
          status: "unverified",
        }),
      }),
      decided("F3", "resolved", {
        carried: Carried.make({
          id: EntryIdSchema.make("F9"),
          status: "confirmed",
        }),
        evidence: [],
      }),
      decided("F4", "refuted", { severity: "important" }),
    ],
    notes: [
      Note.make({
        at: T0,
        by: lead,
        kind: "assumption",
        text: "inputs are trusted",
      }),
      Note.make({ at: T0, by: lead, kind: "limit", text: "no tests read" }),
    ],
  });

  const md = Directive.make({ reasons: [], status: "partial" }).markdown({
    ledger,
    seal: bareSeal({
      freshnessUnverified: "git timed out",
      recheckOf: SealIdSchema.make("directorate-20251231000000-000001"),
    }),
  });

  assert.match(
    md,
    /^1\. \*\*\[Minor\] title F1\*\* — `src\/a\.ts:2` · defect · correctness · previously unverified \(F7 in `directorate-20251231000000-000001`\)$/mu
  );

  assert.match(
    md,
    /^- title F2 — was `src\/a\.ts:2` \(minor, F8 → F2, previously unverified\); resolved by directorate_compliance: because `src\/a\.ts:1`$/mu
  );

  // No evidence: the line ends at the rationale, with no trailing space.
  assert.match(
    md,
    /^- title F3 — was `src\/a\.ts:2` \(minor, F9 → F3\); resolved by directorate_compliance: because$/mu
  );

  assert.match(
    md,
    /^- title F4 — `src\/a\.ts:2` \(important, raised by directorate_auditor; refuted by directorate_compliance: because `src\/a\.ts:1`\)$/mu
  );

  assert.match(md, /^- Limit: no tests read$/mu);
  assert.match(md, /^- Freshness not verified: git timed out$/mu);
  // Only assumptions are listed under Recorded Assumptions; limits stay under Outside Containment.
  assert.match(
    md,
    /\n### Recorded Assumptions\n- inputs are trusted\n\nExport this review/u
  );
});

const reportEntry = (id: string, o: Partial<Entry> = {}) =>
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

const confirmedBy = (by: Actor, evidence: string[]) =>
  Verdict.make({
    at: T0,
    by,
    evidence,
    rationale: "",
    severity: "important",
    verdict: "confirmed",
  });

const sampleRegion = (o: Partial<Region> = {}) =>
  Region.make({
    file: "src/math.ts",
    id: "R1",
    newEnd: 4,
    newStart: 1,
    patchEnd: 5,
    patchStart: 1,
    readBy: [],
    ...o,
  });

test("render: merged claims of higher severity appear as unverified notes", () => {
  const F1 = reportEntry("F1", {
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

  const F2 = reportEntry("F2", {
    severity: "blocking",
    status: "duplicate",
    verdicts: [
      Verdict.make({
        at: T0,
        by: compliance,
        evidence: ["a:1"],
        of: EntryIdSchema.make("F1"),
        rationale: "",
        verdict: "duplicate",
      }),
    ],
  });

  const ledger = Ledger.make({ entries: [F1, F2], notes: [] });
  const seal = bareSeal({ createdAt: T0, deadline: T0 });
  const md = renderReport({ ledger, reasons: [], seal, status: "complete" });

  assert.match(
    md,
    /Directorate Directive: <Minor Revisions\/Tolerated with Notes>/u
  );
  assert.match(
    md,
    /merged claims of higher severity \(unverified\): F2 blocking/u
  );
});

test("render: one bulk disposition's note appears once, its files capped, and the Directive stays under the output limit", () => {
  const note = `Generated fixtures; skimmed for shape only. ${"x".repeat(600)}`;

  const seal = bareSeal({
    regions: Array.from({ length: 200 }, (_, i) =>
      sampleRegion({
        disposition: "skimmed",
        file: `src/gen/f${i % 50}.ts`,
        id: `r${i}`,
        newEnd: 10 * i + 5,
        newStart: 10 * i + 1,
        note,
      })
    ),
  });

  const out = renderReport({
    ledger: emptyLedger,
    seal,
    ...decision(assess(seal, emptyLedger, {}, "normal")),
  });

  assert.equal(out.split(note).length, 2);
  assert.match(
    out,
    /- skimmed only: Generated fixtures[^\n]*`src\/gen\/f0\.ts` lines 1-5, 501-505, 1001-1005, 1501-1505;[^\n]*; and 30 more files\n/u
  );
  assert.ok(Buffer.byteLength(out) < OUTPUT_MAX_BYTES);
  assert.ok(out.split("\n").length < OUTPUT_MAX_LINES);
  assert.match(out, /Export this review/u);
});

test("assess and render: skips make it partial; orphan duplicates count; refuted important candidates are listed", () => {
  const skipped = bareSeal({
    regions: [sampleRegion({ disposition: "skipped", note: "out of time" })],
  });

  const a = assess(skipped, emptyLedger, {}, "normal");
  assert.equal(a.status, "partial");
  assert.match(
    renderReport({ ledger: emptyLedger, seal: skipped, ...decision(a) }),
    /<Provisional\/Incomplete> — No Confirmed Issues[\s\S]*skipped: out of time/u
  );

  const seal = bareSeal({
    regions: [sampleRegion({ ownerRead: true })],
  });

  const ledger: Ledger = Ledger.make({
    entries: [
      reportEntry("F1", {
        brief: "Check `source`.\n\n- Keep the original scope.",
        severity: "important",
        status: "confirmed",
        verdicts: [
          Verdict.make({
            at: T0,
            by: compliance,
            evidence: ["src/math.ts:2"],
            rationale: "r",
            severity: "blocking",
            verdict: "confirmed",
          }),
        ],
      }),
      reportEntry("F2"),
      reportEntry("F3", {
        severity: "important",
        status: "refuted",
        verdicts: [
          Verdict.make({
            at: T0,
            by: compliance,
            evidence: ["src/math.ts:1"],
            rationale: "guarded by caller",
            verdict: "refuted",
          }),
        ],
      }),
      reportEntry("F4", {
        status: "duplicate",
        verdicts: [
          Verdict.make({
            at: T0,
            by: lead,
            evidence: ["src/math.ts:2"],
            of: EntryIdSchema.make("F3"),
            rationale: "",
            verdict: "duplicate",
          }),
        ],
      }),
      reportEntry("F5", { severity: "important", status: "confirmed" }),
    ],
    notes: [
      Note.make({
        at: T0,
        by: lead,
        kind: "unanswered",
        text: "security auditor timed out",
      }),
    ],
  });

  const b = assess(seal, ledger, {}, "normal");
  assert.match(b.reasons.join(","), /2 leads unverified/u);
  const md = renderReport({ ledger, seal, ...decision(b) });
  assert.match(
    md,
    /\*\*Directorate Directive: <Hold\/Blocking — Do Not Merge>\*\* · status: \*\*partial\*\*/u
  );
  assert.match(md, /### Unverified Leads[\s\S]*title F2[\s\S]*title F4/u);
  assert.ok(
    md.includes(
      "   - **Technical brief:**\n\n     Check `source`.\n\n     - Keep the original scope.\n\n2. **[Important] title F5**"
    )
  );
  assert.doesNotMatch(md, /<\/?(?:details|summary)>/u);
  assert.match(
    md,
    /### Refuted blocking\/important candidates \(cleared by Compliance\)[\s\S]*title F3[\s\S]*guarded by caller/u
  );
  assert.equal(assess(seal, emptyLedger, {}, "normal").status, "complete");
  assert.equal(
    assess(seal, emptyLedger, { unverified: "gh failed" }, "normal").status,
    "partial"
  );
  assert.equal(
    assess(seal, emptyLedger, { stale: ["a"] }, "normal").status,
    "stale"
  );
});

test("render: a failed Auditor on a missing Seat's model is still reported", () => {
  const seal = bareSeal({
    children: [
      new Dispatch({
        agent: "directorate_auditor",
        call: CallIdSchema.make("a1"),
        model: "other/gamma",
        prompt: "seal: x\nquestion: is div ever called with 0?",
        startedAt: T0,
        status: "failed",
      }),
    ],
    panel: ["other/gamma"],
    regions: [sampleRegion()],
  });

  const md = renderReport({
    ledger: emptyLedger,
    seal,
    ...decision(assess(seal, emptyLedger, {}, "normal")),
  });

  assert.match(
    md,
    /- directorate_auditor did not complete: is div ever called with 0\?/u
  );
  assert.match(md, /- Directorate Seat gamma: never launched/u);
});

test("only a subsequent successful retry clears a failed question", () => {
  const fields = {
    agent: "directorate_auditor",
    call: CallIdSchema.make("first"),
    prompt: "question: same",
    startedAt: T0,
  } as const;

  const first = new Dispatch({ ...fields, status: "completed" });

  const failed = new Dispatch({
    ...fields,
    call: CallIdSchema.make("failed"),
    prompt: "question: same\ncheck the guard",
    status: "failed",
  });

  const reviewed = bareSeal({ children: [first, failed] });

  assert.deepEqual(failedDispatches(reviewed, emptyLedger), [failed]);
  assert.equal(assess(reviewed, emptyLedger, {}, "normal").status, "partial");
  assert.equal(
    assess(
      Seal.make(
        Struct.assign(reviewed, {
          children: [
            ...reviewed.children,
            new Dispatch({
              ...fields,
              call: CallIdSchema.make("retry"),
              status: "completed",
            }),
          ],
        })
      ),
      emptyLedger,
      {},
      "normal"
    ).status,
    "complete"
  );
});

/** A ledger whose only note is the lead's answer `text`. */
const answered = (text: string) =>
  Ledger.make({
    entries: [],
    notes: [Note.make({ at: T0, by: lead, kind: "answered" as const, text })],
  });

test("the Liaison's answer settles a twice-failed Auditor question", () => {
  const failed = new Dispatch({
    agent: "directorate_auditor",
    call: CallIdSchema.make("failed"),
    prompt: "seal: x\nquestion: same\ncheck the guard",
    startedAt: T0,
    status: "failed",
  });

  const reviewed = bareSeal({ children: [failed] });

  assert.deepEqual(failedDispatches(reviewed, answered("other")), [failed]);

  const a = assess(reviewed, answered("question: same"), {}, "normal");
  assert.equal(a.status, "complete");
  assert.ok(a.reasons.every((r) => !/unanswered/u.test(r)));
  assert.doesNotMatch(
    renderReport({
      ledger: answered("same"),
      reasons: a.reasons,
      seal: reviewed,
      status: a.status,
    }),
    /did not complete|Unanswered|Outside Containment/u
  );
});

test("a failed Compliance batch is answered once narrowed retries decide every entry on it", () => {
  const seal = bareSeal({});

  const batch = (call: string, ids: string, status: TerminalStatus) =>
    new Dispatch({
      agent: "directorate_compliance",
      call: CallIdSchema.make(call),
      prompt: `seal: ${seal.id}\nentries: [${ids}]`,
      startedAt: T0,
      status,
    });

  const reviewed = Seal.make(
    Struct.assign(seal, {
      children: [
        batch("batch", "F1, F2", "failed"),
        batch("first", "F1", "completed"),
        batch("second", "F2", "completed"),
      ],
    })
  );

  const confirmed = { status: "confirmed" } as const;

  assert.deepEqual(
    failedDispatches(
      reviewed,
      Ledger.make({
        entries: [reportEntry("F1", confirmed), reportEntry("F2")],
        notes: [],
      })
    ),
    [reviewed.children[0]]
  );
  assert.equal(
    assess(
      reviewed,
      Ledger.make({
        entries: [reportEntry("F1", confirmed), reportEntry("F2", confirmed)],
        notes: [],
      }),
      {},
      "normal"
    ).status,
    "complete"
  );
});

test("re-check Directive: names the earlier seal, marks findings still present or new, and lists what was resolved", () => {
  const earlier = SealIdSchema.make("directorate-20260101000000-aaaaaa");

  const seal = bareSeal({
    createdAt: T0,
    deadline: T0,
    id: SealIdSchema.make("directorate-20260101000000-bbbbbb"),
    recheckOf: earlier,
  });

  const still = reportEntry("F1", {
    carried: Carried.make({
      id: EntryIdSchema.make("F3"),
      status: "confirmed",
    }),
    severity: "important",
    status: "confirmed",
    title: "still broken",
    verdicts: [confirmedBy(compliance, ["src/math.ts:2"])],
  });

  const fresh = reportEntry("F2", {
    status: "confirmed",
    title: "introduced by the fix",
    verdicts: [
      Verdict.make(
        Struct.assign(confirmedBy(compliance, ["src/math.ts:2"]), {
          severity: "minor",
        } as const)
      ),
    ],
  });

  const fixed = reportEntry("F3", {
    carried: Carried.make({
      id: EntryIdSchema.make("F5"),
      status: "confirmed",
    }),
    status: "resolved",
    title: "was broken",
    verdicts: [
      Verdict.make({
        at: T0,
        by: compliance,
        evidence: ["src/math.ts:1"],
        rationale: "guarded now",
        verdict: "resolved",
      }),
    ],
  });

  const render = (
    entries: Entry[],
    status: Parameters<typeof renderReport>[0]["status"] = "complete"
  ) =>
    renderReport({
      ledger: Ledger.make({ entries, notes: [] }),
      reasons: [],
      seal,
      status,
    });

  const md = render([still, fresh, fixed]);
  assert.match(md, new RegExp(`re-check of \`${earlier}\``, "u"));
  assert.match(md, /2 verified, 1 resolved, 0 refuted/u);
  assert.match(md, /New findings: 1 · Carried findings: 1 .*1 resolved/u);
  assert.match(md, /verification pass unknown/u);

  const retained = still.decided(
    Verdict.make(
      Struct.assign(confirmedBy(compliance, ["src/math.ts:2"]), {
        seal: earlier,
      })
    )
  );

  const unchanged = render([retained, fresh, fixed]);
  assert.match(unchanged, /0 verified this pass, 1 retained, 0 unknown/u);
  assert.match(unchanged, /F1 · retained from earlier evidence/u);
  assert.match(unchanged, /First fix \(important · F1\)/u);
  assert.match(render([fixed], "partial"), /No clearance/u);

  const updated = still.decided(
    Verdict.make(
      Struct.assign(confirmedBy(compliance, ["src/math.ts:2"]), {
        seal: seal.id,
        severity: "minor",
        rationale: "Only diagnostics depend on the result.",
      } as const)
    )
  );

  const revised = render([updated, fresh, fixed]);

  assert.match(revised, /1 verified this pass/u);
  assert.match(
    revised,
    /important → minor · verified this pass\): Only diagnostics depend/u
  );

  assert.match(
    md,
    new RegExp(
      `still broken\\*\\* .* · still present \\(F3 in \`${earlier}\`\\)`,
      "u"
    )
  );
  assert.match(md, /introduced by the fix\*\* .* · new$/mu);
  assert.match(
    md,
    new RegExp(
      `### Resolved Since \`${earlier}\`\\n- was broken — was \`src/math\\.ts:2\` \\(minor, F5 → F3\\); resolved by directorate_compliance: guarded now \`src/math\\.ts:1\``,
      "u"
    )
  );
  assert.match(
    render([fixed]),
    /<Approved\/Tolerated> — Prior Findings Resolved/u
  );
  assert.match(
    render(
      [
        Entry.make(
          Struct.assign(still, { status: "open", verdicts: [] } as const)
        ),
      ],
      "partial"
    ),
    new RegExp(`verified as F3 in \`${earlier}\`, not re-checked`, "u")
  );
});

const advisoryEntry = (
  id: string,
  kind: "test-gap" | "quality",
  severity: "blocking" | "important" | "minor"
) =>
  reportEntry(id, {
    kind,
    lens: kind === "quality" ? "quality" : "tests",
    severity,
    status: "confirmed",
    title: `advisory ${id}`,
    verdicts: [
      Verdict.make(
        Struct.assign(confirmedBy(compliance, ["a:1"]), { severity })
      ),
    ],
  });

test("Advisory Notes: confirmed test gaps and quality items never set the verdict headline", () => {
  const seal = bareSeal({ createdAt: T0, deadline: T0 });

  const render = (entries: Entry[]) =>
    renderReport({
      ledger: Ledger.make({ entries, notes: [] }),
      reasons: [],
      seal,
      status: "complete",
    });

  const advisoryOnly = render([
    advisoryEntry("F1", "test-gap", "blocking"),
    advisoryEntry("F2", "quality", "important"),
  ]);

  assert.match(
    advisoryOnly,
    /Directorate Directive: <Approved\/Tolerated> — No Anomalies Verified/u
  );
  assert.match(advisoryOnly, / 0 verified, 2 advisory, 0 refuted/u);
  assert.doesNotMatch(advisoryOnly, /### Verdict Findings/u);
  assert.match(
    advisoryOnly,
    /### Advisory Notes\n_[^\n]*never set the verdict\._\nA1\. \*\*\[Blocking\] advisory F1\*\* — `src\/math\.ts:2` · test-gap · tests$/mu
  );
  assert.match(advisoryOnly, /^A2\. \*\*\[Important\] advisory F2\*\*/mu);

  const mixed = render([
    advisoryEntry("F1", "test-gap", "blocking"),
    reportEntry("F2", {
      status: "confirmed",
      verdicts: [
        Verdict.make(
          Struct.assign(confirmedBy(compliance, ["a:1"]), {
            severity: "minor",
          } as const)
        ),
      ],
    }),
  ]);

  assert.match(
    mixed,
    /Directorate Directive: <Minor Revisions\/Tolerated with Notes>/u
  );
  assert.match(
    mixed,
    /### Verdict Findings\n1\. \*\*\[Minor\] title F2\*\*[\s\S]*### Advisory Notes\n[^\n]*\nA1\. \*\*\[Blocking\] advisory F1\*\*/u
  );
});

test("Advisory Notes: each mode caps the notes it renders and counts the rest", () => {
  const entries = Array.from({ length: 25 }, (_, i) =>
    advisoryEntry(`F${i + 1}`, "quality", "minor")
  );

  const render = (mode: Mode) =>
    renderReport({
      ledger: Ledger.make({ entries, notes: [] }),
      reasons: [],
      seal: bareSeal({ createdAt: T0, deadline: T0, mode }),
      status: "complete",
    });

  for (const [mode, cap] of [
    ["iterate", 3],
    ["standard", 8],
    ["deep-audit", 20],
  ] as const) {
    const md = render(mode);
    assert.equal(md.match(/^A\d+\. /gmu)?.length, cap, mode);
    assert.match(
      md,
      new RegExp(
        `^_${25 - cap} more advisory notes beyond the ${mode} cap of ${cap} stay in the dossier`,
        "mu"
      )
    );
    assert.match(md, /<Approved\/Tolerated> — No Anomalies Verified/u);
  }
});

const seatActor = (session: string) =>
  Actor.make({
    agent: "directorate_seat",
    session: SessionIdSchema.make(session),
  });

const seatRun = (model: string, session: string) =>
  new Dispatch({
    agent: "directorate_seat",
    call: CallIdSchema.make(`call_${session}`),
    model,
    prompt: "seal: x",
    session: SessionIdSchema.make(session),
    startedAt: T0,
    status: "completed",
  });

/** The rendered Directorate Seats table, header and rows. */
const seatTable = (md: string) =>
  md.split("### Directorate Seats\n")[1]?.split("\n\n")[0]?.split("\n");

const panelRender = (mode: Mode, entries: Entry[]) =>
  renderReport({
    ledger: Ledger.make({ entries, notes: [] }),
    reasons: [],
    seal: bareSeal({
      children: [
        seatRun("p/alpha", "ses_alpha"),
        seatRun("p/beta", "ses_beta"),
      ],
      createdAt: T0,
      deadline: T0,
      mode,
      panel: ["p/alpha", "p/beta"],
    }),
    status: "complete",
  });

test("Seats table: an open gate-advised note is not counted as confirmed or listed as the seat's own", () => {
  const md = panelRender("standard", [
    reportEntry("F1", {
      raisedBy: seatActor("ses_alpha"),
      status: "confirmed",
      verdicts: [confirmedBy(compliance, ["a:1"])],
    }),
    reportEntry("F2", {
      anchor: Anchor.make({
        endLine: 3,
        line: 3,
        path: "src/math.ts",
        side: "new",
      }),
      raisedBy: seatActor("ses_alpha"),
      risk: RiskCard.make({
        blastRadius: "local",
        impact: "maintainability",
        triggerRealism: "proven-caller",
      }),
    }),
  ]);

  assert.deepEqual(seatTable(md), [
    "| Seat | Review | Raised | Confirmed | Only this seat |",
    "|---|---|---|---|---|",
    "| alpha | completed | 2 | 1 | #1 |",
    "| beta | completed | 0 | 0 | — |",
  ]);
});

test("Seats table: confirmed notes beyond the advisory cap are counted but not labelled", () => {
  const md = panelRender(
    "iterate",
    ["F1", "F2", "F3", "F4"].map((id, i) =>
      Entry.make(
        Struct.assign(advisoryEntry(id, "quality", "minor"), {
          anchor: Anchor.make({
            endLine: i + 1,
            line: i + 1,
            path: "src/math.ts",
            side: "new",
          }),
          raisedBy: seatActor("ses_beta"),
        })
      )
    )
  );

  assert.deepEqual(seatTable(md), [
    "| Seat | Review | Raised | Confirmed | Only this seat |",
    "|---|---|---|---|---|",
    "| alpha | completed | 0 | 0 | — |",
    "| beta | completed | 4 | 4 | A1 A2 A3 |",
  ]);
});

const decision = ({ reasons, status }: ReturnType<typeof assess>) => ({
  reasons,
  status,
});
