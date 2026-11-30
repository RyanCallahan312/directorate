import { DateTime } from "effect";
import type { Stream } from "effect";

import type { Seal } from "../../seal/record.ts";
import type { ReviewObservation } from "../../seal/seal.ts";
import { isLocked } from "../../workflow/review/window.ts";
import type { Phase } from "../../workflow/review/window.ts";
import type { Ledger } from "../ledger/entry.ts";
import {
  dispatchName,
  outstandingDispatches,
  perSession,
} from "./lifecycle.ts";
import type { Dispatch } from "./lifecycle.ts";

export const LOCKED_WAIT_REPLY =
  "The budget is locked: call directorate_report now; it stops the runs still going.";

export const finishedSince = (waiting: readonly Dispatch[], seal: Seal) => {
  const still = new Set(outstandingDispatches(seal).map((x) => x.call));

  return seal.children.filter(
    (x) => waiting.some((w) => w.call === x.call) && !still.has(x.call)
  );
};

export const isWaitReady = (
  waiting: readonly Dispatch[],
  phase: Phase,
  seen: Stream.Success<ReturnType<ReviewObservation["Service"]["observe"]>>
) =>
  seen.seal.reportedAt !== undefined ||
  seen.phase !== phase ||
  finishedSince(waiting, seen.seal).length > 0;

const recordedInRound = (ledger: Ledger, run: Dispatch) => {
  const since = (at: DateTime.Utc) =>
    DateTime.toEpochMillis(at) >= DateTime.toEpochMillis(run.startedAt);

  const raised = ledger.entries
    .filter((e) => e.raisedBy.session === run.session && since(e.createdAt))
    .map((e) => e.id);

  const decided = ledger.entries.flatMap((e) =>
    [...(e.history ?? []), ...e.verdicts]
      .values()
      .filter((v) => v.by.session === run.session && since(v.at))
      .map((v) => `${e.id} ${v.verdict}`)
      .toArray()
  );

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

    lines.push(
      still.length
        ? `Still running (${still.length}): ${still.map((x) => `${dispatchName(x)}${x.session ? ` (${x.session})` : ""}`).join(", ")}. Decide or route what finished, then call directorate_wait again; do not end your turn while any run.`
        : "Nothing else is running. Decide or route the new entries, then call directorate_report."
    );
  }

  return lines.join("\n");
};
