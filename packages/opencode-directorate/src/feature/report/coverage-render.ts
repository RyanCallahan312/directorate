import { Match } from "effect";

import type { coverageSummary } from "../../seal/coverage.ts";
import type { Seal } from "../../seal/record.ts";
import type { Region } from "../../seal/region.ts";
import { Seat as SeatAgent } from "../agents/agent.ts";
import {
  dispatchName,
  dispatchQuestion,
  failedDispatches,
  isFailed,
  missingSeats,
  outstandingDispatches,
  seatName,
} from "../dispatch/lifecycle.ts";
import type { Ledger } from "../ledger/entry.ts";

const group = (rs: readonly Region[]) =>
  [...Map.groupBy(rs, (r) => r.file)].map(
    ([f, ranges]) =>
      [
        f,
        ranges.map((r) =>
          r.newEnd ? `${r.newStart}-${r.newEnd}` : "metadata"
        ),
      ] as const
  );

/** How many files one coverage line lists before the rest are counted. */
const FILES_PER_NOTE = 20;

/** One line per distinct note: a bulk disposition's note once, then the files and line ranges it covers. */
const byNote = (label: string, rs: readonly Region[]) =>
  [...Map.groupBy(rs, (r) => r.note ?? "")].map(([note, regions]) => {
    const files = group(regions);

    const listed = files
      .slice(0, FILES_PER_NOTE)
      .map(([f, ranges]) => `\`${f}\` lines ${ranges.join(", ")}`);

    const more = files.length - listed.length;

    return `- ${label}${note ? `: ${note}` : ""} — ${listed.join("; ")}${more ? `; and ${more} more files` : ""}`;
  });

const personnelOutsideContainment = (seal: Seal, ledger: Ledger) => {
  const lines: string[] = [];

  // A failed Seat is reported once, as its seat.
  const seatless = missingSeats(seal);

  for (const c of [
    ...outstandingDispatches(seal),
    ...failedDispatches(seal, ledger),
  ]) {
    if (!seatless.some((s) => s.runs.includes(c))) {
      lines.push(
        `- ${dispatchName(c)} did not ${isFailed(c) ? "complete" : "finish"}: ${dispatchQuestion(c)}`
      );
    }
  }

  for (const s of seatless) {
    const explanation = Match.value(s.status).pipe(
      Match.when(
        "partial",
        () => `${s.unread} of ${seal.regions.length} regions unread`
      ),
      Match.when("failed", () => "its review failed"),
      Match.whenOr(
        "not launched",
        "launching",
        "running",
        "completed",
        () => "never launched"
      ),
      Match.exhaustive
    );

    lines.push(`- ${SeatAgent.title} ${seatName(s.model)}: ${explanation}`);
  }

  return lines;
};

export const outsideContainment = (
  seal: Seal,
  ledger: Ledger,
  cov: ReturnType<typeof coverageSummary>
) => {
  const nr: string[] = [];

  for (const [f, rs] of group(cov.unread)) {
    nr.push(`- \`${f}\` lines ${rs.join(", ")}: not read`);
  }

  nr.push(
    ...byNote("skimmed only", cov.skimmed),
    ...byNote("skipped", cov.skipped)
  );

  for (const f of seal.files.filter(
    (file) => file.excluded && file.isChanged
  )) {
    nr.push(`- \`${f.path}\`: ${f.excluded}`);
  }

  nr.push(...personnelOutsideContainment(seal, ledger));

  for (const n of ledger.notes.filter((note) => note.isNotReviewed)) {
    nr.push(`- ${n.isUnanswered ? "Unanswered question" : "Limit"}: ${n.text}`);
  }

  if (seal.staleFiles?.length) {
    nr.push(
      `- Containment drift (changed after sealing and not re-verified): ${seal.staleFiles.map((f) => `\`${f}\``).join(", ")}`
    );
  }

  if (seal.freshnessUnverified) {
    nr.push(`- Freshness not verified: ${seal.freshnessUnverified}`);
  }

  return nr;
};
