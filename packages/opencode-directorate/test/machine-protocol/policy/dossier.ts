import assert from "node:assert/strict";
import { test } from "node:test";

import { Schema } from "effect";

import { Dispatch } from "../../../src/feature/dispatch/lifecycle.ts";
import {
  currentSeverity,
  decide,
  reopen,
  resolvedTarget,
  unresolved,
  verdictError,
} from "../../../src/feature/ledger/decide.ts";
import {
  Carried,
  Entry,
  Ledger,
  LedgerJson,
  nthEntryId,
  Note,
  Verdict,
} from "../../../src/feature/ledger/entry.ts";
import type { VerdictKindSchema } from "../../../src/feature/ledger/entry.ts";
import {
  assess,
  driftCleared,
  Gates,
  pushedBack,
} from "../../../src/feature/report/directive.ts";
import {
  heldAfterFreshness,
  heldBeforeFreshness,
} from "../../../src/feature/report/gates.ts";
import { Anchor } from "../../../src/seal/region.ts";
import { bareSeal, emptyLedger } from "../../fixtures.ts";
import { actor, at, call, region, validSeal } from "./fixtures.ts";

const auditor = actor("auditor", 1);
const compliance = actor("compliance", 2);

const entry = (id: number) =>
  Entry.make({
    anchor: Anchor.make({ endLine: 1, line: 1, path: "src/a.ts", side: "new" }),
    consequence: "c",
    createdAt: at(0),
    evidence: ["src/a.ts:1"],
    id: nthEntryId(id),
    kind: "defect",
    lens: "correctness",
    quote: "return true",
    raisedBy: auditor,
    severity: "minor",
    status: "open",
    title: `Entry ${id}`,
    trigger: "check",
    verdicts: [],
  });

const verdict = (
  kind: typeof VerdictKindSchema.Type,
  extra: Pick<Partial<Verdict>, "of" | "severity"> = {}
) =>
  Verdict.make({
    ...extra,
    at: at(1),
    by: compliance,
    evidence: ["src/a.ts:1"],
    rationale: "checked",
    verdict: kind,
  });

const isLedger = Schema.is(Ledger);
const encodeLedger = Schema.encodeSync(LedgerJson);
const decodeLedger = Schema.decodeSync(LedgerJson);
const encodeGates = Schema.encodeSync(Schema.fromJsonString(Gates));

const validLedger = (ledger: Ledger) => {
  assert.ok(isLedger(ledger));
  const bytes = encodeLedger(ledger);
  assert.equal(encodeLedger(decodeLedger(bytes)), bytes);
};

const duplicateChain = (
  root: Entry,
  rest: readonly Entry[],
  independent: readonly Entry[]
) => {
  let ledger = Ledger.make({
    entries: [root, ...rest, ...independent],
    notes: [],
  });

  // Tail-first leaves each duplicate target open or confirmed when the edge is admitted.
  for (const [index, candidate] of [...rest.entries()].toReversed()) {
    const target = ledger.entries[index];
    assert.ok(target);
    const duplicate = verdict("duplicate", { of: target.id });
    assert.equal(
      verdictError(candidate, compliance, duplicate, ledger),
      undefined
    );
    ({ ledger } = decide(ledger, candidate.decided(duplicate)));
  }

  return ledger;
};

const checkRevision = (
  graph: Ledger,
  root: Entry,
  kind: "refuted" | "resolved",
  chainLength: number
) => {
  const claim = verdict(kind);
  assert.equal(verdictError(root, compliance, claim, graph), undefined);
  const decidedRoot = root.decided(claim);
  const ended = decide(graph, decidedRoot);
  const toReopen = graph.entries.slice(1, chainLength + 1);
  const unrelated = graph.entries.slice(chainLength + 1);
  assert.equal(
    encodeLedger(
      Ledger.make({
        entries: ended.ledger.entries.slice(chainLength + 1),
        notes: [],
      })
    ),
    encodeLedger(Ledger.make({ entries: unrelated, notes: [] })),
    "L-GRAPH independent root and duplicate keep their values"
  );
  assert.deepEqual(
    ended.reopened,
    toReopen.map(({ id }) => id),
    "L-GRAPH all direct and transitive duplicates reopen, and only those"
  );
  assert.deepEqual(ended.ledger.entryById(root.id), decidedRoot);

  for (const old of toReopen) {
    const next = ended.ledger.entryById(old.id);
    assert.ok(next);
    assert.deepEqual(
      next.history,
      [...(old.history ?? []), ...old.verdicts],
      "L-GRAPH archives old history before current verdicts"
    );
    assert.deepEqual(next.verdicts, []);
    assert.equal(next.status, "open");
    assert.equal(
      next.severity,
      "important",
      "L-GRAPH keeps the latest confirmation's changed severity"
    );
    assert.equal(
      next.staleReason,
      `the entry it duplicated (${root.id}) was ${kind}; decide it on its own`
    );
  }

  assert.deepEqual(
    unresolved(ended.ledger).map(({ id }) => id),
    toReopen.map(({ id }) => id)
  );
  validLedger(ended.ledger);
};

test("L-GRAPH: refute or resolve reopens just the target's entire duplicate chain", () => {
  const confirmed = verdict("confirmed", { severity: "important" });

  const root = Entry.make({
    ...entry(1).decided(confirmed),
    carried: Carried.make({ id: nthEntryId(98), status: "confirmed" }),
  });

  const other = entry(50).decided(confirmed);

  const independent = [
    other,
    entry(51).decided(verdict("duplicate", { of: other.id })),
  ];

  for (let length = 2; length <= 9; length += 1) {
    const rest = Array.from({ length }, (_, index) =>
      Entry.make({
        ...entry(index + 2).decided(confirmed),
        history: [verdict("refuted")],
      })
    );

    const graph = duplicateChain(root, rest, independent);
    const leaf = graph.entryById(nthEntryId(length + 1));
    assert.ok(leaf);
    assert.deepEqual(resolvedTarget(graph, leaf), root);
    assert.deepEqual(unresolved(graph), []);
    checkRevision(graph, root, "refuted", length);
    checkRevision(graph, root, "resolved", length);
    const absent = decide(graph, entry(99));
    assert.deepEqual(absent.reopened, []);
    assert.equal(
      encodeLedger(absent.ledger),
      encodeLedger(graph),
      "absent replacement preserves ledger value"
    );
  }

  assert.equal(currentSeverity(reopen(root, "new evidence")), "important");
});

test("L-GRAPH: confirmed, resolved, missing and cyclic duplicate targets differ", () => {
  const root = entry(1).decided(verdict("confirmed"));

  const resolved = Entry.make({
    ...entry(2).decided(verdict("resolved")),
    carried: Carried.make({ id: nthEntryId(98), status: "confirmed" }),
  });

  const duplicate = (id: number, target: number) =>
    entry(id).decided(verdict("duplicate", { of: nthEntryId(target) }));

  const rows = [
    [duplicate(3, 1), root],
    [duplicate(4, 2), resolved],
    [duplicate(5, 99), undefined],
    [duplicate(6, 7), undefined],
    [duplicate(7, 6), undefined],
  ] as const;

  const ledger = Ledger.make({
    entries: [root, resolved, ...rows.map(([item]) => item)],
    notes: [],
  });

  for (const [from, target] of rows) {
    assert.deepEqual(
      resolvedTarget(ledger, from),
      target,
      `L-GRAPH resolves target of ${from.id}`
    );
  }

  assert.deepEqual(
    unresolved(ledger).map(({ id }) => id),
    ["F4", "F5", "F6", "F7"],
    "L-GRAPH only a confirmed target clears a duplicate"
  );
  validLedger(ledger);
});

const dossier = emptyLedger.filed(entry(1));
const unavailable: Parameters<typeof heldAfterFreshness>[3] = undefined;

test("R-GATES: ordered holds accumulate IDs, are quiet when repeated and are bypassed while locked", () => {
  const run = Dispatch.make({
    agent: "directorate_auditor",
    call: call(1),
    prompt: "question",
    startedAt: at(0),
    status: "launching",
  });

  const model = "provider/model";

  let seal = bareSeal({
    children: [run],
    gates: Gates.make({ coverage: ["Rprevious"] }),
    panel: [model],
    regions: [region()],
  });

  assert.equal(
    heldBeforeFreshness(seal, "locked"),
    undefined,
    "R-GATES locked pre-freshness bypass"
  );
  assert.equal(
    heldAfterFreshness(seal, dossier, "locked", { fingerprint: "changed" }),
    undefined,
    "R-GATES locked post-freshness bypass"
  );

  for (const expected of [
    { coverage: ["Rprevious", "R1"] },
    { panel: [`${model}:0`] },
    { children: [run.call] },
  ]) {
    const hold = heldBeforeFreshness(seal, "drain");
    assert.deepEqual(
      hold?.remembered,
      expected,
      "R-GATES Coverage > Seats > Personnel"
    );
    assert.ok(hold);
    seal = pushedBack(seal, hold.remembered);
    validSeal(seal);
  }

  assert.equal(heldBeforeFreshness(seal, "drain"), undefined);
  const hold = heldAfterFreshness(seal, dossier, "drain", unavailable);
  assert.deepEqual(
    hold?.remembered,
    { open: ["F1:open:0:0"] },
    "R-GATES unknown freshness still reaches dossier"
  );
  assert.ok(hold);
  const remembered = pushedBack(seal, hold.remembered);
  assert.equal(
    heldAfterFreshness(remembered, dossier, "drain", unavailable),
    undefined,
    "R-GATES remembered dossier must not hold again"
  );
  assert.equal(
    encodeGates(remembered.gates.remembering({})),
    encodeGates(remembered.gates)
  );
  validSeal(remembered);
});

test("R-GATES: Drift precedes Dossier but only for new fingerprints before a refresh", () => {
  const seal = bareSeal({
    freshnessUnverified: "prior read failed",
    staleFiles: ["src/a.ts"],
  });

  const changed = { fingerprint: "changed" };
  const drift = heldAfterFreshness(seal, dossier, "normal", changed);
  assert.deepEqual(
    drift?.remembered,
    { freshness: changed.fingerprint },
    "R-GATES Drift before Dossier"
  );
  assert.ok(drift);
  const remembered = pushedBack(seal, drift.remembered);
  const dossierOnly = { open: ["F1:open:0:0"] };
  assert.deepEqual(
    heldAfterFreshness(remembered, dossier, "normal", changed)?.remembered,
    dossierOnly,
    "R-GATES same drift yields to Dossier"
  );
  assert.deepEqual(
    heldAfterFreshness(seal, dossier, "normal", {
      fingerprint: seal.fingerprint,
    })?.remembered,
    dossierOnly,
    "R-GATES original fingerprint is not drift"
  );
  assert.deepEqual(
    heldAfterFreshness(
      bareSeal({ ...seal, refreshes: 1 }),
      dossier,
      "normal",
      changed
    )?.remembered,
    dossierOnly,
    "R-GATES first refresh exhausts drift hold"
  );

  const other = heldAfterFreshness(remembered, dossier, "normal", {
    fingerprint: "another",
  });

  assert.ok(other);
  assert.deepEqual(
    heldAfterFreshness(
      pushedBack(remembered, other.remembered),
      dossier,
      "normal",
      changed
    )?.remembered,
    drift.remembered,
    "R-GATES drift remembers only the last fingerprint"
  );

  const fresh = driftCleared(remembered);
  assert.deepEqual(
    fresh,
    bareSeal({ ...seal, gates: Gates.make({}), staleFiles: undefined }),
    "R-GATES refresh clears gate memory and stale files only"
  );
  validSeal(fresh);
});

test("R-STATUS: completeness and ordered reasons are independent of gate memory", () => {
  const clean = assess(bareSeal({}), emptyLedger, {}, "locked");
  assert.equal(clean.status, "complete", "R-STATUS lock alone is not partial");
  assert.deepEqual(clean.reasons, ["time budget ran out"]);

  const seal = bareSeal({
    gates: Gates.make({ coverage: ["R1"], open: ["F1:open:0:0"] }),
    regions: [region()],
  });

  const ledger = dossier.noted(
    Note.make({ at: at(1), by: auditor, kind: "unanswered", text: "question" })
  );

  assert.equal(heldBeforeFreshness(seal, "normal"), undefined);
  assert.equal(
    heldAfterFreshness(seal, ledger, "normal", unavailable),
    undefined
  );
  const partial = assess(seal, ledger, { unverified: "read failed" }, "normal");

  const reasons = [
    "1 regions unread",
    "1 leads unverified",
    "some questions went unanswered",
    "freshness could not be verified",
  ];

  assert.equal(
    partial.status,
    "partial",
    "R-STATUS remembered gaps still make assessment partial"
  );
  assert.deepEqual(
    partial.reasons,
    reasons,
    "R-STATUS partial reasons are ordered"
  );

  const stale = assess(
    seal,
    ledger,
    { stale: ["src/a.ts"], unverified: "read failed" },
    "locked"
  );

  assert.equal(stale.status, "stale", "R-STATUS stale wins over partial");
  assert.deepEqual(stale.reasons, [
    ...reasons,
    "code changed after the seal (1 change)",
    "time budget ran out",
  ]);
});
