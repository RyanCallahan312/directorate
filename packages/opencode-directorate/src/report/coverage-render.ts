import { Match } from "effect";

import { SeatAgent } from "#agents/agent.ts";
import { failedDispatches } from "#dispatch/obligations.ts";
import { missingSeats } from "#dispatch/panel.ts";
import {
  dispatchName,
  dispatchQuestion,
  isDispatchFailed,
  outstandingDispatches,
  seatName,
} from "#dispatch/run.ts";
import type { Ledger } from "#ledger/entry.ts";
import type { coverageSummary } from "#seal/coverage.ts";
import type { Seal } from "#seal/record.ts";
import type { Region } from "#seal/region.ts";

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

const FILES_PER_NOTE = 20;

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

  const seatless = missingSeats(seal);

  for (const c of [
    ...outstandingDispatches(seal),
    ...failedDispatches(seal, ledger),
  ]) {
    if (!seatless.some((s) => s.runs.includes(c))) {
      lines.push(
        `- ${dispatchName(c)} did not ${isDispatchFailed(c) ? "complete" : "finish"}: ${dispatchQuestion(c)}`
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
  const limited = new Set(cov.contextLimited);

  for (const [f, rs] of group(cov.unread.filter((r) => !limited.has(r)))) {
    nr.push(`- \`${f}\` lines ${rs.join(", ")}: not read`);
  }

  for (const [f, rs] of group(cov.contextLimited)) {
    nr.push(
      `- \`${f}\` lines ${rs.join(", ")}: partially read (context-limited)`
    );
  }

  for (const [origin, rs] of Map.groupBy(cov.inherited, (r) => r.inherited)) {
    const files = group(rs).map(([f]) => `\`${f}\``);
    const listed = files.slice(0, FILES_PER_NOTE);
    const more = files.length - listed.length;

    nr.push(
      `- Inherited from \`${origin}\` without re-reading (unchanged since): ${rs.length} region${rs.length === 1 ? "" : "s"} in ${listed.join(", ")}${more ? ` and ${more} more files` : ""}`
    );
  }

  nr.push(
    ...byNote("skimmed only", cov.skimmed),
    ...byNote("skipped", cov.skipped)
  );

  for (const f of cov.excluded) {
    nr.push(`- \`${f.path}\`: ${f.excluded}`);
  }

  nr.push(...personnelOutsideContainment(seal, ledger));

  for (const n of ledger.notes.filter((note) => note.isNotReviewed)) {
    nr.push(`- ${n.isUnanswered ? "Unanswered question" : "Limit"}: ${n.text}`);
  }

  if (seal.staleFiles !== undefined && seal.staleFiles.length > 0) {
    const files = seal.staleFiles.map((f) => `\`${f}\``).join(", ");

    nr.push(
      seal.queuesDriftAsDelta
        ? `- Next delta (edited after this snapshot was sealed; a re-check reads them fresh): ${files}`
        : `- Containment drift (changed after sealing and not re-verified): ${files}`
    );
  }

  if (
    seal.freshnessUnverified !== undefined &&
    seal.freshnessUnverified !== ""
  ) {
    nr.push(`- Freshness not verified: ${seal.freshnessUnverified}`);
  }

  return nr;
};
