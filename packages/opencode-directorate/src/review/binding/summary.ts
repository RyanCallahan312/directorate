import type { Effect } from "effect";

import { Compliance, SeatAgent } from "#agents/agent.ts";
import { seatName } from "#dispatch/run.ts";
import { currentSeverity } from "#ledger/decide.ts";
import type { Entry, EntryId } from "#ledger/entry.ts";
import { describeSearch } from "#ledger/investigation.ts";
import { briefBlock, gateNotice } from "#review/brief.ts";
import type { prepareRecheckCapture } from "#review/lifecycle/recheck.ts";
import { lensRoutingLine, routeLenses } from "#review/routing.ts";
import { coverageSummary } from "#seal/coverage.ts";
import { inventory } from "#seal/partitions.ts";
import type { Seal } from "#seal/record.ts";
import { mappedFiles } from "#seal/seal.ts";

const endsLine = (seal: Seal) =>
  `base ${seal.baseLabel} · head ${seal.pinsCommit || seal.pinsIndex ? seal.headLabel : "working tree (snapshotted)"}`;

const briefLines = (seal: Seal) =>
  [
    seal.brief
      ? [
          "",
          briefBlock(seal.brief),
          "The Directorate delivers this brief to every Auditor, Seat, and Compliance worker itself; do not restate it.",
        ].join("\n")
      : undefined,
    seal.intentGate?.awaiting === true
      ? `\n${gateNotice(seal.intentGate)}`
      : undefined,
  ]
    .filter((line) => line !== undefined)
    .join("\n") || undefined;

const lensesOffLine = (seal: Seal) =>
  seal.lensesOff
    ? `Lenses disabled by directorate.jsonc: ${seal.lensesOff.join(", ")}. Do not assign them; entries under them are rejected.`
    : undefined;

const routingLine = (seal: Seal, paths: readonly string[]) =>
  seal.regions.length
    ? lensRoutingLine(routeLenses(seal.mode, seal.lensesOff, paths))
    : undefined;

const panelLine = (seal: Seal, panel: readonly string[]) =>
  `Directorate Seats (${panel.length}): ${panel.map(seatName).join(", ")}. ${
    seal.awaitsIntent
      ? `Convene them once the requester confirms the brief with directorate_intent: until then every dispatch is refused.`
      : `Convene ${panel.length} ${SeatAgent.id} subagents now, in one turn, without a model: The Directorate assigns each launch the next open seat's model.`
  }`;

/** The first read: a review whose Change Map is large enough to distill reads the map before its regions. */
const nextRead = (seal: Seal, distillLines: number) => {
  const lines = mappedFiles(seal).reduce((n, f) => n + f.added + f.removed, 0);

  return lines > distillLines
    ? `Next: call directorate_map with the seal (a ${lines}-line ${seal.target.wholeFiles ? "read" : "change"}), then read every region with directorate_diff (call it with only the seal to get the next unread chunk).`
    : "Next: read every region with directorate_diff (call it with only the seal to get the next unread chunk).";
};

/** The seal result. `distillLines` is the configured `DistillLines`, the threshold the Change Map distills above. */
export const sealSummary = (seal: Seal, distillLines: number) => {
  const changedFiles = seal.files.filter((f) => f.isChanged);
  const regionIds = Map.groupBy(seal.regions, (r) => r.file);

  const rows = changedFiles.slice(0, 300).map(
    (f) =>
      `| ${f.path}${f.oldPath !== undefined && f.oldPath !== "" ? ` (from ${f.oldPath})` : ""} | ${f.status} | +${f.added} −${f.removed} | ${
        regionIds
          .get(f.path)
          ?.map((r) => r.id)
          .join(" ") ?? "—"
      } | ${f.excluded ?? ""} |`
  );

  const unchanged = seal.files.length - changedFiles.length;

  const instruction = seal.regions.length
    ? nextRead(seal, distillLines)
    : "Nothing to review in this target. Inform the requester, or seal a different target.";

  return [
    `Containment sealed \`${seal.id}\`: ${seal.description}.`,
    `${endsLine(seal)} · ${seal.files.length} files · ${seal.regions.length} regions · budget ${seal.budgetMinutes} min.`,
    seal.profile &&
      `Profile: ${seal.profile.name} · review policy: ${seal.mode}.`,
    inventory(seal),
    lensesOffLine(seal),
    routingLine(
      seal,
      changedFiles.map((f) => f.path)
    ),
    briefLines(seal),
    seal.panel && seal.regions.length ? panelLine(seal, seal.panel) : undefined,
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
    seal.awaitsIntent
      ? "Next: confirm or replace this plan before reading."
      : instruction,
  ]
    .filter((line) => line !== undefined)
    .join("\n");
};

const priorInvestigation = (entry: Entry) => {
  const last = entry.investigations?.at(-1);
  const checked = entry.investigations?.findLast((i) => i.search !== undefined);

  if (!last) {
    return "";
  }

  const earlier =
    checked && checked !== last
      ? ` Last completed search: ${describeSearch(checked)}`
      : "";

  return ` · Prior investigation (history only): ${describeSearch(last)}${earlier}`;
};

export const recheckSummary = (
  earlier: Seal,
  r: Effect.Success<
    Effect.Success<ReturnType<typeof prepareRecheckCapture>>["attempt"]
  >["out"]
) => {
  const cov = coverageSummary(r.seal);

  const carried = (ids: readonly EntryId[]) =>
    r.ledger.entries
      .filter((e) => ids.includes(e.id))
      .map(
        (e) =>
          `- ${e.id} (${currentSeverity(e)}, ${e.carried?.id} in the earlier review) ${e.title}${priorInvestigation(e)}`
      )
      .join("\n");

  return [
    `Containment sealed \`${r.seal.id}\`, a re-check of \`${earlier.id}\` (${r.seal.mode}): ${r.seal.description}.`,
    r.advanced
      ? `Target advanced from the earlier review's ${endsLine(earlier)} (${earlier.description}).`
      : undefined,
    `${endsLine(r.seal)} · ${r.seal.regions.length} regions, ${cov.inherited.length} inherited (read in an earlier review and unchanged) · ${cov.unread.length} to read · budget ${r.seal.budgetMinutes} min.`,
    earlier.panel
      ? "The earlier review had a panel; a re-check runs without Directorate Seats."
      : undefined,
    r.seal.profile &&
      `Profile: ${r.seal.profile.name} · review policy: ${r.seal.mode}.`,
    inventory(r.seal),
    lensesOffLine(r.seal),
    routingLine(r.seal, r.files),
    briefLines(r.seal),
    "",
    `Fingerprint cache: ${r.cache.cached.length} file${r.cache.cached.length === 1 ? "" : "s"} unchanged since the earlier review, ${r.cache.fresh.length} changed or new${r.cache.dropped.length ? `, ${r.cache.dropped.length} no longer in the change` : ""}.`,
    r.cache.callerStale.length
      ? `Caller-stale (unchanged, but they import code whose exported signature changed: ${r.cache.signatureMoved.join(", ")}); read them again: ${r.cache.callerStale.join(", ")}`
      : undefined,
    r.files.length
      ? `Changed since the earlier review: ${r.files.join(", ")}`
      : "No changes detected in the selected files. Revisit any reopened claims and their supporting evidence.",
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
    r.seal.awaitsIntent
      ? "Next: confirm or replace this plan before reading."
      : `Next: read the unread regions with directorate_diff, look for new defects only in code changed since the earlier review, and route the reopened findings to ${Compliance.id}: confirmed (re-anchored) if still present, resolved with the fixing lines if fixed, refuted if it never held.`,
  ]
    .filter((line) => line !== undefined)
    .join("\n");
};
