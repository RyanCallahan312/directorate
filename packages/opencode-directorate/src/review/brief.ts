import { Schema } from "effect";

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
  riskAppetite: Schema.optional(IntentClaim),
  unverifiableExternal: Schema.Array(Schema.String),
}) {}

/** The `seal.json` field group owned by the intent brief. */
export const Intent = Schema.Struct({ brief: Schema.optional(IntentBrief) });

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
  text?.trim() ? IntentClaim.stated(text) : undefined;

const GENERIC_GOAL = "Find defects the sealed change introduces";

/** Formalize what the requester stated, or nothing when they stated nothing. */
export const statedBrief = (
  stated: StatedIntent | undefined,
  question: string | undefined
) => {
  const goal = statedOne(stated?.goal) ?? statedOne(question);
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
    return;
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

const listed = (items: readonly IntentClaim[]) =>
  items.map((c) => c.tagged).join("; ");

const briefRows = (brief: IntentBrief) =>
  [
    ["in scope", listed(brief.inScope)],
    ["excluded", listed(brief.explicitExclusions)],
    ["risk appetite", brief.riskAppetite?.tagged],
    ["expected target", brief.expectedTarget?.tagged],
    ["unverifiable external", brief.unverifiableExternal.join("; ")],
  ] as const;

export const BRIEF_HEADING = "[intent brief · read-only · frozen at sealing]";

/** The block The Directorate appends to every worker assignment: the brief alone, never the dossier. */
export const briefBlock = (brief: IntentBrief) =>
  [
    BRIEF_HEADING,
    `goal: ${brief.goal.tagged}`,
    ...briefRows(brief).flatMap(([label, value]) =>
      value ? [`${label}: ${value}`] : []
    ),
    "This is the requester's intent as recorded at sealing. It bounds where you look; it is not evidence and names no findings. Do not file entries about excluded areas. Claims marked (inferred) are The Directorate's reading, not the requester's words.",
  ].join("\n");

export const withBrief = (prompt: string, brief: IntentBrief) =>
  [prompt.trimEnd(), briefBlock(brief)].filter(Boolean).join("\n\n");

/** The one-line readback in the Directive's heading. */
export const briefReadback = (brief: IntentBrief) =>
  [
    `Intent: ${brief.goal.tagged}`,
    ...briefRows(brief).flatMap(([label, value]) =>
      value ? [`${label}: ${value}`] : []
    ),
  ].join(" · ");
