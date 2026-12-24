import { Schema } from "effect";

import { Compliance, SeatAgent } from "#agents/agent.ts";
import { isPartialSeat, missingSeats } from "#dispatch/panel.ts";
import { outstandingDispatches, seatName } from "#dispatch/run.ts";
import { currentSeverity } from "#ledger/decide.ts";
import type { Ledger } from "#ledger/entry.ts";
import { GapGateSchema } from "#report/directive.ts";
import type { GapGate, Remembered } from "#report/directive.ts";
import { isDraining, isLocked } from "#review/window.ts";
import type { Phase } from "#review/window.ts";
import { coverageSummary } from "#seal/coverage.ts";
import type { Seal } from "#seal/record.ts";

export class Hold extends Schema.Class<Hold, { readonly brand: unique symbol }>(
  "directorate/Hold"
)({
  ids: Schema.Array(Schema.String),
  key: GapGateSchema,
  message: Schema.String,
}) {}

const hold = (key: GapGate, ids: readonly string[], message: string) =>
  Hold.make({ ids, key, message });

export const coverageGate = (seal: Seal): Hold | undefined => {
  const cov = coverageSummary(seal);

  if (!cov.unread.length) {
    return undefined;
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

export const seatsGate = (seal: Seal, phase: Phase): Hold | undefined => {
  const missing = missingSeats(seal);

  if (!missing.length) {
    return undefined;
  }

  return hold(
    "panel",
    missing.map((s) => `${s.model}:${s.runs.length}`),
    `Protocol hold (Seats): ${missing.length} of ${seal.panel?.length ?? 0} Directorate Seats ${missing.some((s) => isPartialSeat(s.status)) ? "did not finish reading all regions" : "returned no review"}: ${missing.map((s) => `${seatName(s.model)} (${isPartialSeat(s.status) ? `${s.unread} regions unread` : s.status})`).join(", ")}. ${isDraining(phase) ? "Seats can no longer be launched or continued during drain." : `Continue a partial seat in its existing session or launch a new ${SeatAgent.id} without a model (The Directorate assigns it); leave a seat that failed twice.`} Calling directorate_report again files a partial review.`
  );
};

export const personnelGate = (seal: Seal): Hold | undefined => {
  const running = outstandingDispatches(seal);

  if (!running.length) {
    return undefined;
  }

  return hold(
    "children",
    running.map((r) => r.call),
    `Protocol hold (Active Personnel): Still running: ${running.map((r) => `${r.agent} (${r.session ?? r.call})`).join(", ")}. Call directorate_wait to wait for them without ending your turn, then verify their entries. Calling directorate_report again terminates them and marks their questions unanswered.`
  );
};

export const dossierGate = (ledger: Ledger): Hold | undefined => {
  const open = ledger.unresolvedEntries();

  if (!open.length) {
    return undefined;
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
  fingerprint: string,
  changed: readonly string[]
) =>
  fingerprint !== seal.fingerprint &&
  !seal.queuesDriftAsDelta &&
  !seal.gates.heldFingerprint(fingerprint)
    ? `Protocol hold (Containment Drift): the target moved after sealing. Changes: ${changed.map((path) => `\`${path}\``).join(", ")}. Call directorate_report again to file a stale Directive. If a fresh review is needed, start a new seal with recheck on the updated target.`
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
  changed: Schema.Array(Schema.String),
  fingerprint: Schema.String,
});

export const heldBeforeFreshness = (seal: Seal, ledger: Ledger, phase: Phase) =>
  holdUnseenGap(seal, phase, coverageGate(seal)) ??
  holdUnseenGap(seal, phase, seatsGate(seal, phase)) ??
  holdUnseenGap(seal, phase, personnelGate(seal)) ??
  holdUnseenGap(seal, phase, dossierGate(ledger));

export const heldDrift = (
  seal: Seal,
  current: typeof FingerprintSchema.Type
) => {
  const drift = driftGate(seal, current.fingerprint, current.changed);

  return drift !== undefined && drift !== ""
    ? pushBack({ freshness: current.fingerprint }, drift)
    : undefined;
};
