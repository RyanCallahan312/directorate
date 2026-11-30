import type { Effect } from "effect";

import { Compliance, SeatAgent } from "../../../feature/agents/agent.ts";
import { seatName } from "../../../feature/dispatch/lifecycle.ts";
import { currentSeverity } from "../../../feature/ledger/decide.ts";
import type { EntryId } from "../../../feature/ledger/entry.ts";
import { coverageSummary } from "../../../seal/coverage.ts";
import type { Seal } from "../../../seal/record.ts";
import type { rechecking } from "../lifecycle.ts";

// ---------- what a start tells the Liaison ----------

/** A seal's pinned ends: its base, and its head commit or the snapshotted working tree. */
const endsLine = (seal: Seal) =>
  `base ${seal.baseSha.slice(0, 12)} · head ${seal.pinsCommit ? seal.headSha.slice(0, 12) : "working tree (snapshotted)"}`;

/** The lenses directorate.json disabled for a seal, if any. */
const lensesOffLine = (seal: Seal) =>
  seal.lensesOff
    ? `Lenses disabled by directorate.json: ${seal.lensesOff.join(", ")}. Do not assign them; entries under them are rejected.`
    : undefined;

/** What a new seal tells the Liaison: its ends, the changed files and their regions, and what to do next. */
export const sealSummary = (seal: Seal) => {
  const changedFiles = seal.files.filter((f) => f.isChanged);
  const regionIds = Map.groupBy(seal.regions, (r) => r.file);

  const rows = changedFiles.slice(0, 300).map(
    (f) =>
      `| ${f.path}${f.oldPath ? ` (from ${f.oldPath})` : ""} | ${f.status} | +${f.added} −${f.removed} | ${
        regionIds
          .get(f.path)
          ?.map((r) => r.id)
          .join(" ") || "—"
      } | ${f.excluded ?? ""} |`
  );

  const unchanged = seal.files.length - changedFiles.length;

  return [
    `Containment sealed \`${seal.id}\`: ${seal.description}.`,
    `${endsLine(seal)} · ${seal.files.length} files · ${seal.regions.length} regions · budget ${seal.budgetMinutes} min.`,
    lensesOffLine(seal),
    seal.panel && seal.regions.length
      ? `Directorate Seats (${seal.panel.length}): ${seal.panel.map(seatName).join(", ")}. Convene ${seal.panel.length} ${SeatAgent.id} subagents now, in one turn, without a model: The Directorate assigns each launch the next open seat's model.`
      : undefined,
    "",
    "| File | Status | Lines | Regions | Excluded |",
    "|---|---|---|---|---|",
    ...rows,
    changedFiles.length > rows.length
      ? `| … ${changedFiles.length - rows.length} more files | | | | |`
      : undefined,
    unchanged
      ? `\n${unchanged} unchanged files in scope (whole-file regions; directorate_ls lists them).`
      : undefined,
    "",
    seal.regions.length
      ? "Next: read every region with directorate_diff (call it with only the seal to get the next unread chunk)."
      : "Nothing to review in this target. Inform the requester, or seal a different target.",
  ]
    .filter((line) => line !== undefined)
    .join("\n");
};

/** What a re-check seal tells the Liaison: what changed, which carried findings to re-decide, and what was left open. */
export const recheckSummary = (
  earlier: Seal,
  r: Effect.Success<
    Effect.Success<ReturnType<typeof rechecking>>["attempt"]
  >["out"]
) => {
  const cov = coverageSummary(r.seal);

  const carried = (ids: readonly EntryId[]) =>
    r.ledger.entries
      .filter((e) => ids.includes(e.id))
      .map(
        (e) =>
          `- ${e.id} (${currentSeverity(e)}, ${e.carried?.id} in the earlier review) ${e.title}`
      )
      .join("\n");

  return [
    `Containment sealed \`${r.seal.id}\`, a re-check of \`${earlier.id}\` (${r.seal.mode}): ${r.seal.description}.`,
    `${endsLine(r.seal)} · ${r.seal.regions.length} regions, ${cov.read} already read in the earlier review and unchanged · ${cov.unread.length} to read · budget ${r.seal.budgetMinutes} min.`,
    earlier.panel
      ? "The earlier review had a panel; a re-check runs without Directorate Seats."
      : undefined,
    lensesOffLine(r.seal),
    "",
    r.files.length
      ? `Changed since the earlier review: ${r.files.join(", ")}`
      : "Nothing changed since the earlier review: its findings stand unless a change elsewhere fixes one.",
    r.reopened.length
      ? `\nReopened for re-decision (route to ${Compliance.id}):\n${carried(r.reopened)}`
      : undefined,
    r.kept.length
      ? `\nStill confirmed (nothing they rest on changed; route one to ${Compliance.id} only if a change elsewhere may fix it):\n${carried(r.kept)}`
      : undefined,
    r.unanswered.length
      ? `\nUnanswered in the earlier review (answer them if the change touched them, else note them again):\n${r.unanswered.map((t) => `- ${t}`).join("\n")}`
      : undefined,
    "",
    `Next: read the unread regions with directorate_diff, look for new defects only in code changed since the earlier review, and route the reopened findings to ${Compliance.id}: confirmed (re-anchored) if still present, resolved with the fixing lines if fixed, refuted if it never held.`,
  ]
    .filter((line) => line !== undefined)
    .join("\n");
};
