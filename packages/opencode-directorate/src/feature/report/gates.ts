import { Schema } from "effect";

import { coverageSummary } from "../../seal/coverage.ts";
import type { Seal } from "../../seal/record.ts";
import { isDraining, isLocked } from "../../workflow/review/window.ts";
import type { Phase } from "../../workflow/review/window.ts";
import { Compliance, SeatAgent } from "../agents/agent.ts";
import { isPartialSeat, missingSeats } from "../dispatch/panel.ts";
import { outstandingDispatches, seatName } from "../dispatch/run.ts";
import { currentSeverity } from "../ledger/decide.ts";
import type { Ledger } from "../ledger/entry.ts";
import { GapGateSchema } from "./directive.ts";
import type { GapGate, Remembered } from "./directive.ts";

export class Hold extends Schema.Class<Hold, { readonly brand: unique symbol }>(
  "directorate/Hold"
)({
  ids: Schema.Array(Schema.String),
  key: GapGateSchema,
  message: Schema.String,
}) {}

const hold = (key: GapGate, ids: readonly string[], message: string) =>
  Hold.make({ ids, key, message });

export const coverageGate = (seal: Seal) => {
  const cov = coverageSummary(seal);

  if (!cov.unread.length) {
    return;
  }

  return hold(
    "coverage",
    cov.unread.map((r) => r.id),
    `Protocol hold (Coverage): ${cov.unread.length} of ${cov.total} regions unread: ${cov.unread
      .slice(0, 40)
      .map((r) => `${r.id} ${r.file}:${r.newStart}-${r.newEnd}`)
      .join(
        ", "
      )}. Read them with directorate_diff, or record directorate_coverage dispositions. Calling directorate_report again files a <Partial/Incomplete> directive.`
  );
};

export const seatsGate = (seal: Seal, phase: Phase) => {
  const missing = missingSeats(seal);

  if (!missing.length) {
    return;
  }

  return hold(
    "panel",
    missing.map((s) => `${s.model}:${s.runs.length}`),
    `Protocol hold (Seats): ${missing.length} of ${seal.panel?.length ?? 0} Directorate Seats ${missing.some((s) => isPartialSeat(s.status)) ? "did not finish reading all regions" : "returned no review"}: ${missing.map((s) => `${seatName(s.model)} (${isPartialSeat(s.status) ? `${s.unread} regions unread` : s.status})`).join(", ")}. ${isDraining(phase) ? "Seats can no longer be launched or continued during drain." : `Continue a partial seat in its existing session or launch a new ${SeatAgent.id} without a model (The Directorate assigns it); leave a seat that failed twice.`} Calling directorate_report again files a partial review.`
  );
};

export const personnelGate = (seal: Seal) => {
  const running = outstandingDispatches(seal);

  if (!running.length) {
    return;
  }

  return hold(
    "children",
    running.map((r) => r.call),
    `Protocol hold (Active Personnel): Still running: ${running.map((r) => `${r.agent} (${r.session ?? r.call})`).join(", ")}. Call directorate_wait to wait for them without ending your turn, then verify their entries. Calling directorate_report again terminates them and marks their questions unanswered.`
  );
};

export const dossierGate = (ledger: Ledger) => {
  const open = ledger.unresolvedEntries();

  if (!open.length) {
    return;
  }

  return hold(
    "open",
    open.map(
      (e) =>
        `${e.id}:${e.status}:${e.verdicts.length}:${e.history?.length ?? 0}`
    ),
    `Protocol hold (Unverified Dossier): ${open.length} entries are unresolved: ${open.map((e) => `${e.id} (${currentSeverity(e)}, by ${e.raisedBy.agent}${e.isDuplicate ? ", duplicate of an unconfirmed entry" : ""})`).join(", ")}. Decide minor Auditor/Seat entries yourself; route the rest to ${Compliance.id}. Calling directorate_report again renders them as unverified leads.`
  );
};

export const pushesBack = (seal: Seal, phase: Phase, { ids, key }: Hold) =>
  isLocked(phase) ? undefined : seal.gates.gapMemoryFor(key, ids);

export const driftGate = (
  seal: Seal,
  phase: Phase,
  fingerprint: string,
  unfetched: string | undefined
) =>
  fingerprint !== seal.fingerprint &&
  seal.refreshes < 1 &&
  !seal.gates.heldFingerprint(fingerprint) &&
  !isLocked(phase)
    ? `Protocol hold (Containment Drift): the artifact changed after sealing${unfetched ? ` (${unfetched})` : ""}. Call directorate_refresh to re-contain once, read the new regions, and re-verify reopened entries; then call directorate_report again.`
    : undefined;

const pushBack = (remembered: Remembered, message: string) => ({
  message,
  remembered,
});

const holdUnseenGap = (seal: Seal, phase: Phase, gate: Hold | undefined) => {
  const remembered = gate && pushesBack(seal, phase, gate);

  return gate && remembered ? pushBack(remembered, gate.message) : undefined;
};

const FingerprintSchema = Schema.Struct({
  fingerprint: Schema.String,
  unfetched: Schema.optional(Schema.String),
});

export const heldBeforeFreshness = (seal: Seal, phase: Phase) =>
  holdUnseenGap(seal, phase, coverageGate(seal)) ??
  holdUnseenGap(seal, phase, seatsGate(seal, phase)) ??
  holdUnseenGap(seal, phase, personnelGate(seal));

export const heldAfterFreshness = (
  seal: Seal,
  ledger: Ledger,
  phase: Phase,
  current: typeof FingerprintSchema.Type | undefined
) => {
  const drift =
    current && driftGate(seal, phase, current.fingerprint, current.unfetched);

  if (current && drift) {
    return pushBack({ freshness: current.fingerprint }, drift);
  }

  return holdUnseenGap(seal, phase, dossierGate(ledger));
};
