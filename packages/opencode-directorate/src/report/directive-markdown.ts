import type { Actor } from "#agents/agent.ts";
import { actorName, seatName } from "#dispatch/run.ts";
import { RANK } from "#ledger/decide.ts";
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

const reviewOutcome = (
  input: DirectiveMarkdown,
  dossier: ReturnType<typeof projectDossier>
) => {
  const { seal, ledger } = input;

  if (!seal.recheckOf) {
    return [];
  }

  const fresh = dossier.verdict.filter((f) => !f.e.carried);
  const previous = dossier.verdict.filter((f) => f.e.carried);
  const checked = previous.filter((f) => f.e.verdicts.at(-1)?.seal === seal.id);

  const unknown = previous.filter(
    (f) => f.e.verdicts.at(-1)?.seal === undefined
  );

  const retained = previous.length - checked.length - unknown.length;
  const fixed = dossier.resolved.filter((e) => e.carried);
  const rejected = dossier.refuted.filter((e) => e.carried);
  const open = ledger.unresolvedEntries().filter((e) => e.carried);

  return [
    `**Re-check:** New findings: ${fresh.length} · Carried findings: ${previous.length} (${checked.length} verified this pass, ${retained} retained, ${unknown.length} unknown) · ${fixed.length} resolved · ${rejected.length} refuted · ${open.length} still open.`,
  ];
};

const decisionSummary = (
  directive: Directive,
  input: DirectiveMarkdown,
  dossier: ReturnType<typeof projectDossier>
) => {
  const { seal } = input;
  const out: string[] = [];
  const [first] = dossier.verdict;

  if (!directive.isComplete) {
    const next =
      (seal.staleFiles?.length ?? 0) > 0
        ? "Re-check the changed target before relying on this review."
        : "Address the gaps below before relying on this review.";

    out.push(`> **No clearance.** ${next}`);
  }

  if (first) {
    const { e } = first;
    out.push(
      `> **First fix (${first.sev} · ${e.id}):** ${e.title} — \`${e.anchor.path}:${e.anchor.line}\`. ${e.fix?.trim() ?? e.consequence}`
    );
  }

  const open = dossier.leads
    .filter((e) => !e.isDuplicate)
    .toSorted((a, b) => RANK[a.activeSeverity] - RANK[b.activeSeverity]);

  const [lead] = open;

  if (lead) {
    const gap = lead.investigations?.findLast(
      (record) =>
        record.seal === seal.id &&
        record.revision === lead.revision &&
        record.search !== undefined
    );

    const id = lead.carried ? `${lead.carried.id} → ${lead.id}` : lead.id;

    out.push(
      gap?.search
        ? `> **Evidence needed for ${id} (${gap.search.source}):** ${gap.search.missing} ${gap.search.next}`
        : `> **Still open (${id}):** ${lead.title}. Check whether ${lead.trigger} leads to ${lead.consequence}.`
    );
  }

  return [...out, ...reviewOutcome(input, dossier)];
};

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
    ...decisionSummary(directive, input, dossier),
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
