import { Struct, Schema } from "effect";
import type { DateTime } from "effect";

import { Time } from "#platform/stored.ts";
import { Target } from "#seal/target.ts";

export const ProvenanceSchema = Schema.Literals(["user-stated", "inferred"]);

const isUserStated = Schema.is(ProvenanceSchema.pick(["user-stated"]));

const ClaimText = Schema.String.check(
  Schema.makeFilter(
    (s: string) => s.trim().length > 0 || "An intent claim needs text."
  )
);

/** One statement of the requester's intent and where it came from. */
export class IntentClaim extends Schema.Class<
  IntentClaim,
  { readonly brand: unique symbol }
>("directorate/IntentClaim")({
  provenance: ProvenanceSchema,
  text: ClaimText,
}) {
  static stated(text: string) {
    return IntentClaim.make({ provenance: "user-stated", text: text.trim() });
  }

  static inferred(text: string) {
    return IntentClaim.make({ provenance: "inferred", text: text.trim() });
  }

  get userStated() {
    return isUserStated(this.provenance);
  }

  get tagged() {
    return this.userStated ? this.text : `${this.text} (inferred)`;
  }
}

const claims = Schema.Array(IntentClaim);

/** The requester's intent, frozen at sealing and shown read-only to every worker. */
export class IntentBrief extends Schema.Class<
  IntentBrief,
  { readonly brand: unique symbol }
>("directorate/IntentBrief")({
  expectedTarget: Schema.optional(IntentClaim),
  explicitExclusions: claims,
  goal: IntentClaim,
  inScope: claims,
  references: Schema.optional(Schema.Array(Schema.String)),
  riskAppetite: Schema.optional(IntentClaim),
  unverifiableExternal: Schema.Array(Schema.String),
}) {
  /** Whether the requester's statement is already this brief's goal or one of its scope claims. */
  states(text: string) {
    return [this.goal, ...this.inScope].some((c) => c.text === text.trim());
  }
}

export const IntentConflictKindSchema = Schema.Literals([
  "sha-mismatch",
  "untouched-scope",
  "unmentioned-subsystem",
  "missing-bar",
  "scope-confirmation",
]);

/** A concrete contradiction between the stated intent and the sealed change. */
export class IntentConflict extends Schema.Class<
  IntentConflict,
  { readonly brand: unique symbol }
>("directorate/IntentConflict")({
  detail: Schema.String,
  kind: IntentConflictKindSchema,
}) {}

/** Only selectors lost during resolution need storing alongside the sealed target. */
export class ReviewProposal extends Schema.Class<
  ReviewProposal,
  { readonly brand: unique symbol }
>("directorate/ReviewProposal")({
  proposedAt: Time,
  inheritedBase: Schema.Boolean,
  requestedRef: Schema.optional(Schema.String),
}) {
  selection(target: Target) {
    if (this.requestedRef === undefined) {
      return target;
    }

    const ref = target.isCommit
      ? { commit: this.requestedRef }
      : { base: this.requestedRef };

    return Target.make(Struct.assign(target, ref));
  }
}

/** The Adaptive Confidence Gate's pause: the conflicts it found and when the requester confirmed the brief. */
export class IntentGate extends Schema.Class<
  IntentGate,
  { readonly brand: unique symbol }
>("directorate/IntentGate")({
  confirmedAt: Schema.optional(Time),
  proposal: Schema.optionalKey(ReviewProposal),
  conflicts: Schema.NonEmptyArray(IntentConflict),
}) {
  get awaiting() {
    return this.confirmedAt === undefined;
  }

  confirmed(this: IntentGate, at: DateTime.Utc) {
    return IntentGate.make(Struct.assign(this, { confirmedAt: at }));
  }
}

/** The `seal.json` field group owned by the intent brief. */
export const Intent = Schema.Struct({
  brief: Schema.optional(IntentBrief),
  intentGate: Schema.optional(IntentGate),
});

const texts = Schema.Array(Schema.String);

export const StatedIntentSchema = Schema.Struct({
  exclusions: Schema.optionalKey(
    texts.annotate({
      description:
        "What the requester explicitly put out of scope, in their words.",
    })
  ),
  expected_target: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The change the requester expects reviewed, as they named it (a commit SHA, PR, branch, or files).",
    })
  ),
  external: Schema.optionalKey(
    texts.annotate({
      description:
        "Sources the requester cited that the repository cannot confirm (tickets, chat, linked documents).",
    })
  ),
  goal: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "What the requester wants this review to establish, in their words.",
    })
  ),
  in_scope: Schema.optionalKey(
    texts.annotate({
      description: "Areas or concerns the requester asked to cover.",
    })
  ),
  request: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The requester's message verbatim, as you received it. Stage 0 checks it against the sealed change; it is not stored.",
    })
  ),
  risk_appetite: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The bar the requester set for what matters (for example only blocking issues, or everything).",
    })
  ),
});

export type StatedIntent = typeof StatedIntentSchema.Type;

const statedAll = (items: readonly string[] | undefined) =>
  [...new Set((items ?? []).map((t) => t.trim()).filter(Boolean))].map((t) =>
    IntentClaim.stated(t)
  );

const statedOne = (text: string | undefined) =>
  text !== undefined && text.trim() !== ""
    ? IntentClaim.stated(text)
    : undefined;

const GENERIC_GOAL = "Find defects the sealed change introduces";

/** Formalize what the requester stated, or nothing when they stated nothing. */
export const statedBrief = (
  stated: StatedIntent | undefined
): IntentBrief | undefined => {
  const goal = statedOne(stated?.goal);
  const inScope = statedAll(stated?.in_scope);
  const explicitExclusions = statedAll(stated?.exclusions);
  const riskAppetite = statedOne(stated?.risk_appetite);
  const expectedTarget = statedOne(stated?.expected_target);
  const unverifiableExternal = statedAll(stated?.external).map((c) => c.text);

  if (
    !goal &&
    !inScope.length &&
    !explicitExclusions.length &&
    !riskAppetite &&
    !expectedTarget &&
    !unverifiableExternal.length
  ) {
    return undefined;
  }

  return IntentBrief.make({
    expectedTarget,
    explicitExclusions,
    goal: goal ?? IntentClaim.inferred(GENERIC_GOAL),
    inScope,
    riskAppetite,
    unverifiableExternal,
  });
};

/**
 * Add the requester's focus to a brief: their goal when they stated none, otherwise one more area they asked to
 * cover, so a focus given beside a goal is kept as a second statement.
 */
export const withFocus = (
  brief: IntentBrief | undefined,
  focus: string | undefined
) => {
  const claim = statedOne(focus);

  if (!claim || brief?.states(claim.text) === true) {
    return brief;
  }

  if (!brief) {
    return IntentBrief.make({
      explicitExclusions: [],
      goal: claim,
      inScope: [],
      unverifiableExternal: [],
    });
  }

  return brief.goal.userStated
    ? IntentBrief.make(
        Struct.assign(brief, { inScope: [...brief.inScope, claim] })
      )
    : IntentBrief.make(Struct.assign(brief, { goal: claim }));
};

/** Apply the requester's answer to a paused brief: each field they answered replaces the recorded one as user-stated. */
export const amendBrief = (brief: IntentBrief, answer: StatedIntent) =>
  IntentBrief.make(
    Struct.assign(brief, {
      expectedTarget: statedOne(answer.expected_target) ?? brief.expectedTarget,
      explicitExclusions:
        answer.exclusions === undefined
          ? brief.explicitExclusions
          : statedAll(answer.exclusions),
      goal: statedOne(answer.goal) ?? brief.goal,
      inScope:
        answer.in_scope === undefined
          ? brief.inScope
          : statedAll(answer.in_scope),
      riskAppetite: statedOne(answer.risk_appetite) ?? brief.riskAppetite,
    })
  );

const listed = (items: readonly IntentClaim[]) =>
  items.map((c) => c.tagged).join("; ");

/** The brief's stated rows after its goal, each as `label: value`, leaving out empty ones. */
const briefRows = (brief: IntentBrief) =>
  (
    [
      ["in scope", listed(brief.inScope)],
      ["excluded", listed(brief.explicitExclusions)],
      ["risk appetite", brief.riskAppetite?.tagged],
      ["expected target", brief.expectedTarget?.tagged],
      ["unverifiable external", brief.unverifiableExternal.join("; ")],
      ["references", brief.references?.join("; ")],
    ] as const
  ).flatMap(([label, value]) =>
    value !== undefined && value !== "" ? [`${label}: ${value}`] : []
  );

export const BRIEF_HEADING = "[intent brief · read-only · frozen at sealing]";

/** The brief as every worker receives it: the brief alone, never the dossier. */
export const briefBlock = (brief: IntentBrief) =>
  [
    BRIEF_HEADING,
    `goal: ${brief.goal.tagged}`,
    ...briefRows(brief),
    "This is the requester's intent as recorded at sealing. It bounds where you look; it is not evidence and names no findings. Do not file entries about excluded areas. Claims marked (inferred) are The Directorate's reading, not the requester's words.",
  ].join("\n");

export const withBrief = (prompt: string, brief: IntentBrief) =>
  [prompt.trimEnd(), briefBlock(brief)].filter(Boolean).join("\n\n");

/** The one-line readback in the Directive's heading. */
export const briefReadback = (brief: IntentBrief) =>
  [`Intent: ${brief.goal.tagged}`, ...briefRows(brief)].join(" · ");

const conflictLine = (c: IntentConflict) => `- ${c.kind}: ${c.detail}`;

/** What the seal result tells the Liaison when the gate paused the review. */
export const gateNotice = (gate: IntentGate) =>
  [
    "Intent check (Stage 0) paused this review before any dispatch. Confirm this scope before work begins:",
    ...gate.conflicts.map(conflictLine),
    "Auditor, Seat, and Compliance dispatches are refused until the requester confirms. Ask them once, quoting these conflicts: with the question tool, or, as a subagent, by ending your turn with the conflicts so whoever dispatched you can ask and send the answer as a follow-up. Then call directorate_intent with the seal and their answer (only the fields they corrected) to confirm the brief, or, if they want a different target, seal it again with abandon: true.",
  ].join("\n");

/** The Directive's record of a pause, so a reader sees what was confirmed. */
export const gateReadback = (gate: IntentGate) =>
  `Intent check: paused on ${[...new Set(gate.conflicts.map((c) => c.kind))].join(", ")} · ${gate.awaiting ? "never confirmed by the requester" : "confirmed by the requester"}`;
