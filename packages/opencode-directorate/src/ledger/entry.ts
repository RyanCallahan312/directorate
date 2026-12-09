import { Schema } from "effect";

import { Actor } from "#agents/agent.ts";
import { Time } from "#platform/stored.ts";
import { Anchor } from "#seal/region.ts";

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

export class Verdict extends Schema.Class<
  Verdict,
  { readonly brand: unique symbol }
>("directorate/Verdict")({
  at: Time,
  by: Actor,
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
  id: EntryIdSchema,
  kind: KindSchema,
  lens: LensSchema,
  quote: Schema.String,
  raisedBy: Actor,
  severity: SeveritySchema,
  staleReason: opt(Schema.String),
  status: EntryStatusSchema,
  title: Schema.String,
  trigger: Schema.String,
  verdicts: list(Verdict),
}) {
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
    return isAdvisoryKind(this.kind);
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

  reopenVerification(reason: string) {
    return new Entry({
      ...this,
      history: [...(this.history ?? []), ...this.verdicts],
      severity: this.activeSeverity,
      staleReason: reason,
      status: "open",
      verdicts: [],
    });
  }

  decided(verdict: Verdict, anchored?: Pick<Entry, "anchor" | "quote">) {
    return new Entry({
      ...this,
      ...anchored,
      staleReason: undefined,
      status: verdict.verdict,
      verdicts: [...this.verdicts, verdict],
    });
  }

  carriedAs(id: EntryId, status: CarriedStatus) {
    return new Entry({
      ...this,
      carried: Carried.make({ id: this.id, status }),
      id,
    });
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

const followDuplicateRoot = (
  ledger: Ledger,
  entry: Entry | undefined,
  followed: Set<EntryId>
): Entry | undefined => {
  if (!entry?.isDuplicate) {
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
        entry.isOpen ||
        (entry.isDuplicate && !this.duplicateRoot(entry)?.isConfirmed)
    );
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

  filed(entry: Entry) {
    return new Ledger({ ...this, entries: [...this.entries, entry] });
  }

  noted(note: Note) {
    return new Ledger({ ...this, notes: [...this.notes, note] });
  }

  withEntries(entries: readonly Entry[]) {
    return new Ledger({ ...this, entries });
  }
}

export const LedgerJson = Schema.fromJsonString(Ledger, { space: 2 });
