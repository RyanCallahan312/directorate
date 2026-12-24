import { DateTime } from "effect";
import type { Stream } from "effect";

import { Compliance } from "#agents/agent.ts";
import type { ReviewObservation } from "#dispatch/ports.ts";
import {
  dispatchName,
  isDispatchFailed,
  outstandingDispatches,
  perSession,
} from "#dispatch/run.ts";
import type { Dispatch } from "#dispatch/run.ts";
import { currentSeverity } from "#ledger/decide.ts";
import { entryIdsIn } from "#ledger/entry.ts";
import type { Entry, Ledger } from "#ledger/entry.ts";
import { isLocked } from "#review/window.ts";
import type { Phase } from "#review/window.ts";
import type { Seal } from "#seal/record.ts";

export const LOCKED_WAIT_REPLY =
  "The budget is locked: call directorate_report now; it stops the runs still going.";

export const finishedSince = (waiting: readonly Dispatch[], seal: Seal) => {
  const still = new Set(outstandingDispatches(seal).map((x) => x.call));

  return seal.children.filter(
    (x) => waiting.some((w) => w.call === x.call) && !still.has(x.call)
  );
};

/** Entries a Compliance run that has not failed was given: going, or verified. */
const routedToCompliance = (seal: Seal) =>
  new Set(
    seal.children.flatMap((c) =>
      Compliance.is(c.agent) && !isDispatchFailed(c) ? entryIdsIn(c.prompt) : []
    )
  );

/** Streamed leads still open and named in no Compliance run but a failed one: ready for verification now. */
export const unroutedLeads = (seal: Seal, ledger: Ledger) => {
  const routed = routedToCompliance(seal);

  return (seal.leads ?? []).flatMap((id) => {
    const entry = ledger.entries.find((e) => e.id === id);

    return entry?.isOpen === true && !routed.has(id) ? [entry] : [];
  });
};

const streamedSince = (start: Seal, seal: Seal) =>
  (seal.leads?.length ?? 0) > (start.leads?.length ?? 0);

export const isWaitReady = (
  start: Seal,
  waiting: readonly Dispatch[],
  phase: Phase,
  seen: Stream.Success<ReturnType<ReviewObservation["Service"]["observe"]>>
) =>
  seen.seal.reportedAt !== undefined ||
  seen.phase !== phase ||
  streamedSince(start, seen.seal) ||
  finishedSince(waiting, seen.seal).length > 0;

/** Tells the Liaison to verify streamed leads now, while discovery runs continue. */
const readyLeadsLine = (leads: readonly Entry[]) =>
  `Ready for ${Compliance.id} now (broken-today leads the risk-budget gate streamed): ${leads
    .map(
      (e) =>
        `${e.id} "${e.title}" (${currentSeverity(e)}, by ${e.raisedBy.agent})`
    )
    .join(
      "; "
    )}. Dispatch ${Compliance.id} with entries: [${leads.map((e) => e.id).join(", ")}] in the background now; do not wait for the discovery runs.`;

const recordedInRound = (ledger: Ledger, run: Dispatch) => {
  const since = (at: DateTime.Utc) =>
    DateTime.toEpochMillis(at) >= DateTime.toEpochMillis(run.startedAt);

  const raised = ledger.entries
    .filter((e) => e.raisedBy.session === run.session && since(e.createdAt))
    .map((e) => e.id);

  const decided = ledger.entries.flatMap((e) => {
    const previousHistory = e.history ?? [];

    return [...previousHistory, ...e.verdicts]

      .values()
      .filter((v) => v.by.session === run.session && since(v.at))
      .map((v) => `${e.id} ${v.verdict}`)
      .toArray();
  });

  return (
    [
      raised.length ? `raised ${raised.join(", ")}` : "",
      decided.length ? `decided ${[...new Set(decided)].join(", ")}` : "",
    ]
      .filter(Boolean)
      .join("; ") || "recorded nothing"
  );
};

export const waitSummary = (
  ledger: Ledger,
  finished: readonly Dispatch[],
  seal: Seal,
  phase: Phase,
  phaseNow: Phase
) => {
  const still = perSession(outstandingDispatches(seal));
  const ready = unroutedLeads(seal, ledger);

  const lines = perSession(finished).map(
    (x) =>
      `- ${dispatchName(x)} ${x.status}${x.session ? ` (${x.session})` : ""}: ${recordedInRound(ledger, x)}`
  );

  if (isLocked(phaseNow)) {
    lines.push(LOCKED_WAIT_REPLY);
  } else {
    if (phaseNow !== phase) {
      lines.push(
        `The budget moved to ${phaseNow}; follow the budget line below.`
      );
    }

    if (ready.length) {
      lines.push(readyLeadsLine(ready));
    }

    lines.push(
      still.length
        ? `Still running (${still.length}): ${still.map((x) => `${dispatchName(x)}${x.session ? ` (${x.session})` : ""}`).join(", ")}. Decide or route what finished, then call directorate_wait again; do not end your turn while any run.`
        : "Nothing else is running. Decide or route the new entries, then call directorate_report."
    );
  }

  return lines.join("\n");
};
