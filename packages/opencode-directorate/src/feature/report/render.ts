// The Directive as markdown: rendered from verified dossier entries only.

import { Schema } from "effect";

import { coverageSummary } from "../../seal/coverage.ts";
import { Seal } from "../../seal/record.ts";
import type { Actor } from "../agents/agent.ts";
import { actorName, seatName } from "../dispatch/lifecycle.ts";
import { unresolved } from "../ledger/decide.ts";
import { Ledger, SeveritySchema } from "../ledger/entry.ts";
import type { Severity } from "../ledger/entry.ts";
import { outsideContainment } from "./coverage-render.ts";
import { DirectiveStatusSchema, isComplete } from "./directive.ts";
import type { DirectiveStatus } from "./directive.ts";
import {
  finding,
  findingOrder,
  renderCandidates,
  renderFindings,
  renderRefuted,
  renderSeats,
  rootsOf,
  seatsRaising,
} from "./findings-render.ts";

const verdicts = Schema.Record(SeveritySchema, Schema.String).make({
  blocking: "<Hold/Blocking — Do Not Merge>",
  important: "<Changes Required/Remediation Needed>",
  minor: "<Minor Revisions/Tolerated with Notes>",
});

const directiveVerdict = (
  top: Severity | undefined,
  status: DirectiveStatus,
  resolved: number
) => {
  if (top) {
    return verdicts[top];
  }

  if (!isComplete(status)) {
    return "<Provisional/Incomplete> — No Confirmed Issues";
  }

  return resolved
    ? "<Approved/Tolerated> — Prior Findings Resolved"
    : "<Approved/Tolerated> — No Anomalies Verified";
};

const withSynthesis = (lines: string[], synthesis: string | undefined) => {
  const text = synthesis?.trim();

  if (text) {
    lines.push("", "### Synthesis", text);
  }

  return lines;
};

/** What a Directive renders from: the reported seal and its dossier, the Directive's status and reasons, and the Liaison's prose. */
export const ReportSchema = Schema.Struct({
  approach: Schema.optional(Schema.String),
  ledger: Ledger,
  reasons: Schema.Array(Schema.String),
  seal: Seal,
  status: DirectiveStatusSchema,
  synthesis: Schema.optional(Schema.String),
});

export const renderReport = (input: typeof ReportSchema.Type): string => {
  const { seal, ledger, status } = input;

  const confirmed = ledger.entries
    .filter((e) => e.isConfirmed)
    .map(finding)
    .toSorted(findingOrder);

  const leads = unresolved(ledger);
  const refuted = ledger.entries.filter((e) => e.isRefuted);
  const resolved = ledger.entries.filter((e) => e.isResolved);

  const merged =
    ledger.entries.filter((e) => e.isDuplicate).length -
    leads.filter((e) => e.isDuplicate).length;

  const verdict = directiveVerdict(confirmed[0]?.sev, status, resolved.length);

  const cov = coverageSummary(seal);
  const roots = rootsOf(ledger);
  const who = (actor: Actor) => actorName(seal, actor);

  const panel = seal.panel?.length
    ? seatsRaising(seal, ledger, roots)
    : undefined;

  const out = [
    `**Directorate Directive: ${verdict}** · status: **${status}** · mode: ${seal.mode}`,
    `Containment: ${seal.description} · seal \`${seal.id}\`${seal.recheckOf ? ` · re-check of \`${seal.recheckOf}\`` : ""} · fingerprint \`${seal.fingerprint.slice(0, 12)}\`${seal.refreshes ? ` · re-contained ${seal.refreshes}×` : ""} · regions ${cov.read}/${cov.total} observed${cov.assessed ? ` (${cov.assessed} by disposition)` : ""}${cov.skimmed.length ? `, ${cov.skimmed.length} skimmed` : ""}${cov.skipped.length ? `, ${cov.skipped.length} skipped` : ""} · ${confirmed.length} verified${seal.recheckOf ? `, ${resolved.length} resolved` : ""}, ${refuted.length} refuted, ${merged} merged, ${leads.length} unverified`,
  ];

  if (panel) {
    out.push(
      `Directorate Seats: ${panel.seats.map((s) => seatName(s.model)).join(", ")} (memetic isolation intact)`
    );
  }

  const question = (seal.question ?? "").trim();

  if (question) {
    out.push(`Focus: ${question}`);
  }

  if (input.reasons.length) {
    out.push(
      `> ${isComplete(status) ? "Directive Note" : `Why ${status}`}: ${input.reasons.join("; ")}`
    );
  }

  if (input.approach?.trim()) {
    out.push("", `**Approach:** ${input.approach.trim()}`);
  }

  out.push(
    ...renderFindings(seal, who, roots, confirmed, panel),
    ...renderCandidates(seal, who, resolved, leads),
    ...renderRefuted(who, refuted),
    ...renderSeats(ledger, confirmed, panel)
  );

  const nr = outsideContainment(seal, ledger, cov);

  if (nr.length) {
    out.push("", "### Outside Containment (Not Reviewed)", ...nr);
  }

  const assumptions = ledger.notes.filter((n) => n.isAssumption);

  if (assumptions.length) {
    out.push(
      "",
      "### Recorded Assumptions",
      ...assumptions.map((n) => `- ${n.text}`)
    );
  }

  return [
    ...withSynthesis(out, input.synthesis),
    "",
    `Export this review: \`/directorate-export ${seal.id}\` (unredacted).`,
  ].join("\n");
};
