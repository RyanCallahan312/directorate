import type { Actor } from "#agents/agent.ts";
import { actorName, seatName } from "#dispatch/run.ts";
import { outsideContainment } from "#report/coverage-render.ts";
import type { Directive } from "#report/directive.ts";
import {
  projectDossier,
  projectDuplicateRoots,
  renderAdvisory,
  renderCandidates,
  renderFindings,
  renderRefuted,
  renderSeats,
  seatsRaising,
} from "#report/findings-render.ts";
import type { ReportSchema } from "#report/render.ts";
import { briefReadback, gateReadback } from "#review/brief.ts";
import { coverageSummary } from "#seal/coverage.ts";

export type DirectiveMarkdown = Omit<
  typeof ReportSchema.Type,
  "reasons" | "status"
>;

const headingLines = (
  directive: Directive,
  input: DirectiveMarkdown,
  dossier: ReturnType<typeof projectDossier>,
  cov: ReturnType<typeof coverageSummary>,
  panel: ReturnType<typeof seatsRaising> | undefined
) => {
  const { seal } = input;
  const { status } = directive;
  const { advisory, leads, merged, refuted, resolved, verdict } = dossier;
  const headline = directive.verdictHeadline(verdict[0]?.sev, resolved.length);

  const out = [
    `**Directorate Directive: ${headline}** · status: **${status}** · mode: ${seal.mode}${seal.profile ? ` · profile: ${seal.profile.name}` : ""}`,
    `Containment: ${seal.description} · seal \`${seal.id}\`${seal.recheckOf ? ` · re-check of \`${seal.recheckOf}\`` : ""} · fingerprint \`${seal.fingerprint.slice(0, 12)}\` · regions ${cov.read}/${cov.total} observed${cov.assessed ? ` (${cov.assessed} by disposition)` : ""}${cov.skimmed.length ? `, ${cov.skimmed.length} skimmed` : ""}${cov.skipped.length ? `, ${cov.skipped.length} skipped` : ""} · ${verdict.length} verified${advisory.length ? `, ${advisory.length} advisory` : ""}${seal.recheckOf ? `, ${resolved.length} resolved` : ""}, ${refuted.length} refuted, ${merged} merged, ${leads.length} unverified`,
  ];

  if (panel) {
    out.push(
      `Directorate Seats: ${panel.seats.map((s) => seatName(s.model)).join(", ")} (memetic isolation intact)`
    );
  }

  const question = (seal.question ?? "").trim();

  if (seal.brief) {
    out.push(briefReadback(seal.brief));
  }

  if (seal.intentGate) {
    out.push(gateReadback(seal.intentGate));
  }

  if (question && !(seal.brief?.states(question) === true)) {
    out.push(`Focus: ${question}`);
  }

  if (directive.reasons.length) {
    out.push(
      `> ${directive.isComplete ? "Directive Note" : `Why ${status}`}: ${directive.reasons.join("; ")}`
    );
  }

  if (input.approach !== undefined && input.approach.trim() !== "") {
    out.push("", `**Approach:** ${input.approach.trim()}`);
  }

  return out;
};

const withSynthesis = (lines: string[], synthesis: string | undefined) => {
  const text = synthesis?.trim();

  if (text !== undefined && text !== "") {
    lines.push("", "### Synthesis", text);
  }

  return lines;
};

export const renderDirectiveMarkdown = (
  directive: Directive,
  input: DirectiveMarkdown
): string => {
  const { seal, ledger } = input;
  const dossier = projectDossier(seal.mode, ledger);
  const cov = coverageSummary(seal);
  const roots = projectDuplicateRoots(ledger);
  const who = (actor: Actor) => actorName(seal, actor);

  const panel =
    seal.panel !== undefined && seal.panel.length > 0
      ? seatsRaising(seal, ledger, roots)
      : undefined;

  const out = headingLines(directive, input, dossier, cov, panel);

  const { leads, refuted, resolved, verdict } = dossier;

  out.push(
    ...renderFindings(seal, who, roots, verdict, panel),
    ...renderAdvisory(seal, who, roots, dossier, panel),
    ...renderCandidates(seal, who, resolved, leads),
    ...renderRefuted(who, refuted),
    ...renderSeats(ledger, dossier, panel)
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
