import { failedDispatches } from "#dispatch/obligations.ts";
import { missingSeats } from "#dispatch/panel.ts";
import {
  dispatchName,
  dispatchQuestion,
  outstandingDispatches,
  seatName,
} from "#dispatch/run.ts";
import { RANK } from "#ledger/decide.ts";
import type { Ledger } from "#ledger/entry.ts";
import { verificationState } from "#ledger/investigation.ts";
import { Directive } from "#report/directive.ts";
import { isLocked, isNormal } from "#review/window.ts";
import type { Phase } from "#review/window.ts";
import { inventory } from "#seal/partitions.ts";
import type { Seal } from "#seal/record.ts";

const WAIT_LIMIT = 6;

export const pendingWork = (seal: Seal, ledger: Ledger, all = false) => {
  const unresolved = ledger.unresolvedEntries();
  const groups = Map.groupBy(unresolved, (e) => ledger.duplicateRoot(e) ?? e);

  const ranked = [...groups]
    .map(([entry, group]) => {
      const [highest] = group.toSorted(
        (a, b) => RANK[a.activeSeverity] - RANK[b.activeSeverity]
      );

      const related = group.filter((e) => e !== entry).map((e) => e.id);

      return { entry, rank: RANK[(highest ?? entry).activeSeverity], related };
    })
    .toSorted((a, b) => a.rank - b.rank);

  const shown = all ? ranked : ranked.slice(0, WAIT_LIMIT);

  const lines = shown.map(
    ({ entry, related }) =>
      `${entry.id} ${entry.activeSeverity} · ${verificationState(seal, entry)} · ${entry.title}${related.length ? ` · dependent: ${related.join(", ")}` : ""}`
  );

  if (shown.length < ranked.length) {
    lines.push(
      `${ranked.length - shown.length} more open groups. See directorate_ledger_list with readiness:true.`
    );
  }

  return lines;
};

export const readiness = (seal: Seal, ledger: Ledger, phase: Phase) => {
  if (seal.reportedAt) {
    return `Readiness · closed. ${seal.planning ? "This proposal was never confirmed." : "The Directive has already been filed."}`;
  }

  if (seal.planning) {
    return [
      inventory(seal, true),
      isLocked(phase)
        ? "Proposal expired. Replace this plan with abandon:true."
        : "Awaiting confirmation. Use directorate_intent after the requester approves.",
    ].join("\n");
  }

  const gaps = Directive.assess(seal, ledger, {}, phase);
  const running = outstandingDispatches(seal);
  const failed = failedDispatches(seal, ledger);
  const seats = missingSeats(seal);
  const notes = ledger.notes.filter((n) => n.isUnanswered);

  const pending = isLocked(phase) ? [] : pendingWork(seal, ledger, true);

  const action = gaps.isComplete
    ? "No known gaps. File when investigation is complete."
    : "Address reachable gaps first. Wait for active work; repeat a challenge only with a new fact or test. Filing with unresolved gaps is partial.";

  return [
    `Readiness · ${phase} · preview only; filing checks freshness and gates again.`,
    inventory(seal, true),
    ...gaps.reasons,
    ...seats.map(
      (s) =>
        `Seat ${seatName(s.model)}: ${s.status} (${s.unread} unread) · ${isNormal(phase) ? "continue or fill this Seat" : "no new Seats in this phase"}`
    ),
    ...running.map(
      (r) => `Active: ${dispatchName(r)} (${r.call}) · ${dispatchQuestion(r)}`
    ),
    ...failed.map((r) => `Failed: ${dispatchName(r)} · ${dispatchQuestion(r)}`),
    ...notes.map((n) => `Unanswered: ${n.text}`),
    ...pending,
    isLocked(phase) ? "Locked: file now with any limits." : action,
  ].join("\n");
};
