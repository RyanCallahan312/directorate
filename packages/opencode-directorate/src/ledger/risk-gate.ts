import { Match, Schema } from "effect";

import {
  EntryIdSchema,
  isBrokenToday,
  isHypothetical,
  isMaintainability,
  Verdict,
} from "#ledger/entry.ts";
import type { Entry, EntryId, Ledger, RiskCard } from "#ledger/entry.ts";
import { isIterate, ModeSchema } from "#review/request.ts";
import type { Mode } from "#review/request.ts";
import { isBaseSide } from "#seal/region.ts";

/** Where the gate sends a candidate before any Compliance run. */
export const GateDecisionSchema = Schema.TaggedUnion({
  Advise: { reason: Schema.String },
  Drop: { reason: Schema.String },
  Merge: { of: EntryIdSchema },
  Verify: {},
});

export type GateDecision = typeof GateDecisionSchema.Type;

const BarSchema = Schema.Struct({
  hypothetical: Schema.Boolean,
  maintainability: Schema.Boolean,
});

/** Which below-bar claims each mode keeps as Advisory Notes; the rest are dropped. */
const KEEPS_BELOW_BAR = Schema.Record(ModeSchema, BarSchema).make({
  "deep-audit": { hypothetical: true, maintainability: true },
  iterate: { hypothetical: false, maintainability: false },
  standard: { hypothetical: false, maintainability: true },
});

const isVerify = GateDecisionSchema.isAnyOf(["Verify"]);

/**
 * Whether the gate streams a candidate to Compliance the moment it is filed: a broken-today risk card bound for
 * verification in iterate. Other modes stream high-impact leads during discovery.
 */
export const streamsToCompliance = (
  mode: Mode,
  candidate: Entry,
  decision: GateDecision
) =>
  isIterate(mode) &&
  isVerify(decision) &&
  candidate.risk !== undefined &&
  isBrokenToday(candidate.risk.impact);

const sameRoot = (candidate: Entry, key: string) => (e: Entry) =>
  !e.isRefuted &&
  !e.isResolved &&
  !e.isDuplicate &&
  e.anchor.path === candidate.anchor.path &&
  e.anchor.line === candidate.anchor.line &&
  isBaseSide(e.anchor.side) === isBaseSide(candidate.anchor.side) &&
  e.risk?.rootCauseKey === key;

const advisedReason = (card: RiskCard) =>
  Match.value(card).pipe(
    Match.when(
      { triggerRealism: isHypothetical },
      () => "hypothetical trigger"
    ),
    Match.when({ impact: isMaintainability }, () => "maintainability only"),
    Match.orElse(() => "regression risk without a proven caller")
  );

const belowBar = (mode: Mode, card: RiskCard) => {
  const keeps = KEEPS_BELOW_BAR[mode];
  const reason = advisedReason(card);

  const kept =
    (!isHypothetical(card.triggerRealism) || keeps.hypothetical) &&
    (!isMaintainability(card.impact) || keeps.maintainability);

  return kept
    ? GateDecisionSchema.cases.Advise.make({ reason })
    : GateDecisionSchema.cases.Drop.make({
        reason: `${reason}: below the ${mode} risk bar`,
      });
};

/**
 * Pre-Compliance risk-budget gate: merges a candidate into an entry with the same file, anchor, and
 * root cause, and routes a claim below the verification bar to Advisory Notes or drops it.
 * A candidate without a risk card goes to Compliance as before.
 */
export const riskGate = (
  mode: Mode,
  ledger: Ledger,
  candidate: Entry
): GateDecision => {
  const card = candidate.risk;

  if (!card) {
    return GateDecisionSchema.cases.Verify.make({});
  }

  const key = card.rootCauseKey;

  const matches = key === undefined ? undefined : sameRoot(candidate, key);

  const twin = matches
    ? ledger.entries.find(
        (e) => matches(e) && (!e.isAdvisory || candidate.isAdvisory)
      )
    : undefined;

  if (twin) {
    return GateDecisionSchema.cases.Merge.make({ of: twin.id });
  }

  return card.isAdvisory
    ? belowBar(mode, card)
    : GateDecisionSchema.cases.Verify.make({});
};

const mergedInto = (entry: Entry, of: EntryId, at: Entry["createdAt"]) =>
  entry.decided(
    Verdict.make({
      at,
      by: entry.raisedBy,
      evidence: entry.evidence,
      of,
      rationale: `Risk-budget gate: same file, anchor, and root cause as ${of}.`,
      verdict: "duplicate",
    })
  );

const fileForVerification = (ledger: Ledger, candidate: Entry) => {
  const key = candidate.risk?.rootCauseKey;

  if (key === undefined || candidate.isAdvisory) {
    return ledger.filed(candidate);
  }

  // Invariant: a later defect becomes the root; it inherits neither the advisory disposition nor a verdict.
  const matches = sameRoot(candidate, key);

  const entries = ledger.entries.map((e) =>
    e.isOpen && e.isGateAdvised && matches(e)
      ? mergedInto(e, candidate.id, candidate.createdAt)
      : e
  );

  return ledger.withEntries([...entries, candidate]);
};

/** The ledger after the gate admits a candidate; a dropped candidate leaves it unchanged. */
export const admitCandidate = (
  ledger: Ledger,
  candidate: Entry,
  decision: GateDecision
) =>
  GateDecisionSchema.match(decision, {
    Advise: () => ledger.filed(candidate),
    Drop: () => ledger,
    Merge: ({ of }) =>
      ledger.filed(mergedInto(candidate, of, candidate.createdAt)),
    Verify: () => fileForVerification(ledger, candidate),
  });
