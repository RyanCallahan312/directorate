import { Option, Struct, Schema } from "effect";

import { Actor } from "#agents/agent.ts";
import { CallIdSchema } from "#platform/host-id.ts";
import { Count, Time } from "#platform/stored.ts";
import { Anchor } from "#seal/region.ts";
import { SealIdSchema } from "#seal/seal-id.ts";

const list = Schema.Array;
const opt = Schema.optional;

const ENTRY_ID = String.raw`F[1-9]\d*`;

export const EntryIdSchema = Schema.String.check(
  Schema.isPattern(new RegExp(`^${ENTRY_ID}$`, "u"))
).pipe(Schema.brand("EntryId"));

export type EntryId = typeof EntryIdSchema.Type;

const isEntryId = Schema.is(EntryIdSchema);

export const asEntryId = Schema.decodeUnknownOption(EntryIdSchema);

export const nthEntryId = (n: number) => EntryIdSchema.make(`F${n}`);

const ENTRY_IDS_IN_TEXT = new RegExp(String.raw`\b${ENTRY_ID}\b`, "gu");

export const entryIdsIn = (text: string) =>
  (text.match(ENTRY_IDS_IN_TEXT) ?? []).filter(isEntryId);

export const SeveritySchema = Schema.Literals([
  "blocking",
  "important",
  "minor",
]);

export type Severity = typeof SeveritySchema.Type;

export const isMinor = Schema.is(SeveritySchema.pick(["minor"]));

export const KindSchema = Schema.Literals(["defect", "test-gap", "quality"]);

/** Test gaps and quality items are advisory: confirmed, but never verdict-bearing. */
const isAdvisoryKind = Schema.is(KindSchema.pick(["test-gap", "quality"]));

/** What a claim breaks: behavior today, a plausible future change, or only the code's shape. */
export const ImpactClassSchema = Schema.Literals([
  "broken-today",
  "regression-risk",
  "maintainability",
]);

export const isBrokenToday = Schema.is(
  ImpactClassSchema.pick(["broken-today"])
);

export const isMaintainability = Schema.is(
  ImpactClassSchema.pick(["maintainability"])
);

const isRegressionRisk = Schema.is(ImpactClassSchema.pick(["regression-risk"]));

/** How real the trigger is: a caller shown on the sealed code, an input at a trust boundary, or neither. */
export const TriggerRealismSchema = Schema.Literals([
  "proven-caller",
  "boundary-input",
  "hypothetical",
]);

export const isHypothetical = Schema.is(
  TriggerRealismSchema.pick(["hypothetical"])
);

const isProvenCaller = Schema.is(TriggerRealismSchema.pick(["proven-caller"]));

/** How far the consequence reaches: one function, its module, or across a contract or trust boundary. */
export const BlastRadiusSchema = Schema.Literals([
  "local",
  "module",
  "cross-boundary",
]);

export class RiskCard extends Schema.Class<
  RiskCard,
  { readonly brand: unique symbol }
>("directorate/RiskCard")({
  blastRadius: BlastRadiusSchema,
  impact: ImpactClassSchema,
  rootCause: opt(Schema.String),
  triggerRealism: TriggerRealismSchema,
}) {
  /** Below the verification bar in every mode: it renders as an Advisory Note without Compliance. */
  get isAdvisory() {
    return (
      isMaintainability(this.impact) ||
      isHypothetical(this.triggerRealism) ||
      (isRegressionRisk(this.impact) && !isProvenCaller(this.triggerRealism))
    );
  }

  /** The dedup key's root-cause part: case- and whitespace-insensitive. */
  get rootCauseKey() {
    const text = this.rootCause?.trim().toLowerCase().replaceAll(/\s+/gu, " ");

    return Option.getOrUndefined(
      Option.filter(Option.fromNullishOr(text), (value) => value !== "")
    );
  }
}

export const LensSchema = Schema.Literals([
  "correctness",
  "security",
  "performance",
  "impact",
  "tests",
  "quality",
  "architecture",
  "ops",
  "docs",
  "ux",
]);

export type Lens = typeof LensSchema.Type;

export const VerdictKindSchema = Schema.Literals([
  "confirmed",
  "refuted",
  "duplicate",
  "resolved",
]);

export const isConfirming = Schema.is(VerdictKindSchema.pick(["confirmed"]));

export const isRefuting = Schema.is(VerdictKindSchema.pick(["refuted"]));

export const isDuplicating = Schema.is(VerdictKindSchema.pick(["duplicate"]));

export const isResolving = Schema.is(VerdictKindSchema.pick(["resolved"]));

export const EntryStatusSchema = Schema.Literals([
  "open",
  "confirmed",
  "refuted",
  "duplicate",
  "resolved",
]);

const isOpenStatus = Schema.is(EntryStatusSchema.pick(["open"]));

const isConfirmedStatus = Schema.is(EntryStatusSchema.pick(["confirmed"]));

const isRefutedStatus = Schema.is(EntryStatusSchema.pick(["refuted"]));

const isDuplicateStatus = Schema.is(EntryStatusSchema.pick(["duplicate"]));

const isResolvedStatus = Schema.is(EntryStatusSchema.pick(["resolved"]));

export const NoteKindSchema = Schema.Literals([
  "unanswered",
  "limit",
  "assumption",
  "answered",
]);

export const isAnswered = Schema.is(NoteKindSchema.pick(["answered"]));

const isUnansweredKind = Schema.is(NoteKindSchema.pick(["unanswered"]));

const isAssumptionKind = Schema.is(NoteKindSchema.pick(["assumption"]));

const isNotReviewedKind = Schema.is(
  NoteKindSchema.pick(["unanswered", "limit"])
);

export const CarriedStatusSchema = Schema.Literals(["confirmed", "unverified"]);

type CarriedStatus = typeof CarriedStatusSchema.Type;

const isVerifiedCarry = Schema.is(CarriedStatusSchema.pick(["confirmed"]));

export const isUnverifiedCarry = Schema.is(
  CarriedStatusSchema.pick(["unverified"])
);

export const VerificationTargetSchema = Schema.Struct({
  id: EntryIdSchema,
  revision: Count,
});

const DetailSchema = Schema.String.check(
  Schema.isPattern(/\S/u),
  Schema.isMaxLength(600)
);

export const MissingEvidenceSchema = Schema.Struct({
  checked: DetailSchema,
  evidence: Schema.Array(Schema.String).check(Schema.isMaxLength(12)),
  missing: DetailSchema,
  next: DetailSchema,
  source: Schema.Literals(["reviewer", "requester", "external"]),
});

/** An explicit return without a verdict. An absent search means the worker did not reach the entry. */
export class Investigation extends Schema.Class<
  Investigation,
  { readonly brand: unique symbol }
>("directorate/Investigation")({
  ...VerificationTargetSchema.fields,
  at: Time,
  by: Actor,
  call: CallIdSchema,
  seal: SealIdSchema,
  search: Schema.optionalKey(MissingEvidenceSchema),
  version: Schema.Literal(1),
}) {}

export class Verdict extends Schema.Class<
  Verdict,
  { readonly brand: unique symbol }
>("directorate/Verdict")({
  at: Time,
  by: Actor,
  call: opt(CallIdSchema),
  seal: opt(SealIdSchema),
  evidence: list(Schema.String),
  of: opt(EntryIdSchema),
  rationale: Schema.String,
  severity: opt(SeveritySchema),
  verdict: VerdictKindSchema,
}) {}

export class Carried extends Schema.Class<
  Carried,
  { readonly brand: unique symbol }
>("directorate/Carried")({
  id: EntryIdSchema,
  status: CarriedStatusSchema,
}) {
  get wasVerified() {
    return isVerifiedCarry(this.status);
  }
}

export class Entry extends Schema.Class<
  Entry,
  { readonly brand: unique symbol }
>("directorate/Entry")({
  anchor: Anchor,
  brief: opt(Schema.String),
  carried: opt(Carried),
  consequence: Schema.String,
  createdAt: Time,
  evidence: list(Schema.String),
  fix: opt(Schema.String),
  history: opt(list(Verdict)),
  investigations: opt(list(Investigation)),
  id: EntryIdSchema,
  kind: KindSchema,
  lens: LensSchema,
  quote: Schema.String,
  raisedBy: Actor,
  risk: opt(RiskCard),
  severity: SeveritySchema,
  staleReason: opt(Schema.String),
  status: EntryStatusSchema,
  title: Schema.String,
  trigger: Schema.String,
  verdicts: list(Verdict),
}) {
  /** Each decision appends a verdict; reopening moves the verdicts to history. */
  get revision() {
    return 2 * (this.history?.length ?? 0) + this.verdicts.length;
  }

  investigated(this: Entry, record: Investigation) {
    const previous = this.investigations ?? [];

    return new Entry(
      Struct.assign(this, {
        investigations: [...previous, record],
      })
    );
  }

  get isOpen() {
    return isOpenStatus(this.status);
  }

  get isConfirmed() {
    return isConfirmedStatus(this.status);
  }

  get isRefuted() {
    return isRefutedStatus(this.status);
  }

  get isDuplicate() {
    return isDuplicateStatus(this.status);
  }

  get isResolved() {
    return isResolvedStatus(this.status);
  }

  get isAdvisory() {
    return isAdvisoryKind(this.kind) || this.isGateAdvised;
  }

  /** Routed to Advisory Notes by its risk card: it needs no Compliance decision. */
  get isGateAdvised() {
    return this.risk?.isAdvisory ?? false;
  }

  get activeSeverity() {
    return (
      this.verdicts.findLast((verdict) => isConfirming(verdict.verdict))
        ?.severity ?? this.severity
    );
  }

  get latestDuplicateTarget() {
    return this.verdicts.findLast((verdict) => isDuplicating(verdict.verdict))
      ?.of;
  }

  reopenVerification(this: Entry, reason: string) {
    const historyItems = this.history ?? [];

    return new Entry(
      Struct.assign(this, {
        history: [...historyItems, ...this.verdicts],
        severity: this.activeSeverity,
        staleReason: reason,
        status: "open",
        verdicts: [],
      } as const)
    );
  }

  decided(
    this: Entry,
    verdict: Verdict,
    anchored?: Pick<Entry, "anchor" | "quote">
  ) {
    return new Entry({
      ...Struct.assign({}, this),
      ...anchored,
      staleReason: undefined,
      status: verdict.verdict,
      verdicts: [...this.verdicts, verdict],
    });
  }

  carriedAs(this: Entry, id: EntryId, status: CarriedStatus) {
    return new Entry(
      Struct.assign(this, {
        carried: Carried.make({ id: this.id, status }),
        id,
      })
    );
  }
}

export class Note extends Schema.Class<Note, { readonly brand: unique symbol }>(
  "directorate/Note"
)({
  at: Time,
  by: Actor,
  kind: NoteKindSchema,
  text: Schema.String,
}) {
  get isUnanswered() {
    return isUnansweredKind(this.kind);
  }

  get isAssumption() {
    return isAssumptionKind(this.kind);
  }

  get isNotReviewed() {
    return isNotReviewedKind(this.kind);
  }
}

const settlesDuplicates = (root: Entry | undefined) =>
  root !== undefined &&
  (root.isConfirmed || (root.isOpen && root.isGateAdvised));

const followDuplicateRoot = (
  ledger: Ledger,
  entry: Entry | undefined,
  followed: Set<EntryId>
): Entry | undefined => {
  if (!(entry?.isDuplicate === true)) {
    return entry;
  }

  if (followed.has(entry.id)) {
    return undefined;
  }

  followed.add(entry.id);

  return followDuplicateRoot(
    ledger,
    ledger.entryById(entry.latestDuplicateTarget),
    followed
  );
};

export class Ledger extends Schema.Class<
  Ledger,
  { readonly brand: unique symbol }
>("directorate/Ledger")({
  entries: list(Entry),
  notes: list(Note),
}) {
  get nextEntryId() {
    return nthEntryId(this.entries.length + 1);
  }

  entryById(id: EntryId | undefined) {
    return this.entries.find((e) => e.id === id);
  }

  duplicateRoot(entry: Entry) {
    return followDuplicateRoot(this, entry, new Set());
  }

  unresolvedEntries(): readonly Entry[] {
    return this.entries.filter(
      (entry) =>
        (entry.isOpen && !entry.isGateAdvised) ||
        (entry.isDuplicate && !settlesDuplicates(this.duplicateRoot(entry)))
    );
  }

  /** Open entries the risk card routed to Advisory Notes: shown, but never verified or counted as leads. */
  get gateAdvised(): readonly Entry[] {
    return this.entries.filter((entry) => entry.isOpen && entry.isGateAdvised);
  }

  recordDecision(entry: Entry) {
    const beforeReopening = this.withEntries(
      this.entries.map((current) => (current.id === entry.id ? entry : current))
    );

    if (!entry.isRefuted && !entry.isResolved) {
      return { ledger: beforeReopening, reopened: [] as const };
    }

    const duplicatesToReopen = beforeReopening.entries.filter(
      (candidate) =>
        candidate.isDuplicate &&
        beforeReopening.duplicateRoot(candidate)?.id === entry.id
    );

    const reopening = new Set(duplicatesToReopen);
    const reason = `the entry it duplicated (${entry.id}) was ${entry.status}; decide it on its own`;

    const reopened: readonly EntryId[] = duplicatesToReopen.map(
      (candidate) => candidate.id
    );

    return {
      ledger: beforeReopening.withEntries(
        beforeReopening.entries.map((candidate) =>
          reopening.has(candidate)
            ? candidate.reopenVerification(reason)
            : candidate
        )
      ),
      reopened,
    };
  }

  filed(this: Ledger, entry: Entry) {
    return new Ledger(
      Struct.assign(this, { entries: [...this.entries, entry] })
    );
  }

  noted(this: Ledger, note: Note) {
    return new Ledger(Struct.assign(this, { notes: [...this.notes, note] }));
  }

  withEntries(this: Ledger, entries: readonly Entry[]) {
    return new Ledger(Struct.assign(this, { entries }));
  }
}

export const LedgerJson = Schema.fromJsonString(Ledger, { space: 2 });
