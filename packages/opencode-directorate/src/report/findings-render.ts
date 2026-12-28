import { Schema } from "effect";

import type { Actor } from "#agents/agent.ts";
import { panelSeats } from "#dispatch/panel.ts";
import { seatName } from "#dispatch/run.ts";
import {
  currentSeverity,
  RANK,
  resolvedTarget,
  unresolved,
} from "#ledger/decide.ts";
import {
  isConfirming,
  isMinor,
  isRefuting,
  isResolving,
  SeveritySchema,
} from "#ledger/entry.ts";
import type { Entry, EntryId, Ledger, Verdict } from "#ledger/entry.ts";
import { currentRun, verificationState } from "#ledger/investigation.ts";
import { ModeSchema } from "#review/request.ts";
import type { Mode } from "#review/request.ts";
import type { Seal } from "#seal/record.ts";
import { isBaseSide } from "#seal/region.ts";

const SEV_LABEL = Schema.Record(SeveritySchema, Schema.String).make({
  blocking: "Blocking",
  important: "Important",
  minor: "Minor",
});

/** Advisory Notes rendered per mode; the rest stay in the dossier. */
const ADVISORY_CAP = Schema.Record(ModeSchema, Schema.Finite).make({
  "deep-audit": 20,
  iterate: 3,
  standard: 8,
});

export const projectDuplicateRoots = (ledger: Ledger) => {
  const root = new Map(
    ledger.entries.map((e) => [e, resolvedTarget(ledger, e)] as const)
  );

  const duplicates = Map.groupBy(
    ledger.entries.filter((e) => e.isDuplicate),
    (d) => root.get(d)?.id
  );

  return { duplicates, root };
};

type Roots = ReturnType<typeof projectDuplicateRoots>;

export const seatsRaising = (seal: Seal, ledger: Ledger, roots: Roots) => {
  const seats = panelSeats(seal);

  const seatOf = (e: Entry) =>
    seats.find((s) => s.sessions.has(e.raisedBy.session))?.model;

  const raised = new Map<EntryId, Set<string>>();

  for (const e of ledger.entries) {
    const root = roots.root.get(e);
    const seat = seatOf(e);

    if (root && seat !== undefined && seat !== "") {
      raised.set(root.id, (raised.get(root.id) ?? new Set()).add(seat));
    }
  }

  return { raised, seatOf, seats };
};

const findingOrder = (a: Finding, b: Finding) =>
  RANK[a.sev] - RANK[b.sev] ||
  a.e.anchor.path.localeCompare(b.e.anchor.path) ||
  a.e.anchor.line - b.e.anchor.line;

const origin = (entry: Entry, recheckOf: string | undefined): string => {
  if (!(recheckOf !== undefined && recheckOf !== "")) {
    return "";
  }

  if (!entry.carried) {
    return " · new";
  }

  const label = entry.carried.wasVerified
    ? "still present"
    : "previously unverified";

  return ` · ${label} (${entry.carried.id} in \`${recheckOf}\`)`;
};

export const finding = (e: Entry) => ({ e, sev: currentSeverity(e) });

type Finding = ReturnType<typeof finding>;

type Panel = ReturnType<typeof seatsRaising>;

type Who = (actor: Actor) => string;

const decision = (who: Who, v: Verdict | undefined) =>
  `${v ? who(v.by) : "?"}: ${v?.rationale ?? ""} ${v?.evidence.map((x) => `\`${x}\``).join(", ") ?? ""}`.trimEnd();

const decisionLine = (
  seal: Seal,
  e: Entry,
  v: Verdict | undefined,
  indent: string
) => {
  if (!v || (e.activeSeverity === e.severity && !e.carried)) {
    return [];
  }

  const change =
    e.activeSeverity === e.severity
      ? ""
      : `${e.severity} → ${e.activeSeverity} · `;

  const recorded = v.seal
    ? "retained from earlier evidence"
    : "verification pass unknown";

  const pass = v.seal === seal.id ? "verified this pass" : recorded;

  return [
    `${indent}- Decision (${e.id} · ${change}${pass}): ${v.rationale || "rationale not recorded"}`,
  ];
};

const renderFinding = (
  seal: Seal,
  who: Who,
  roots: Roots,
  panel: Panel | undefined,
  marker: string,
  { e, sev }: Finding
) => {
  const loc =
    e.anchor.line === e.anchor.endLine
      ? `${e.anchor.path}:${e.anchor.line}`
      : `${e.anchor.path}:${e.anchor.line}-${e.anchor.endLine}`;

  const v = e.verdicts.findLast((x) => isConfirming(x.verdict));
  const dupes = roots.duplicates.get(e.id) ?? [];
  const higher = dupes.filter((d) => RANK[currentSeverity(d)] < RANK[sev]);
  const seats = panel?.raised.get(e.id);
  const indent = " ".repeat(marker.length);

  const out = [
    `${marker}**[${SEV_LABEL[sev]}] ${e.title}** — \`${loc}\`${isBaseSide(e.anchor.side) ? " (base side)" : ""} · ${e.kind} · ${e.lens}${panel ? ` · seats ${seats?.size ?? 0}/${panel.seats.length}` : ""}${origin(e, seal.recheckOf)}${e.isOpen ? " · unverified" : ""}`,
    `${indent}- **Trigger:** ${e.trigger}`,
    `${indent}- **Consequence:** ${e.consequence}`,
  ];

  if (e.fix !== undefined && e.fix !== "") {
    out.push(`${indent}- **Fix:** ${e.fix}`);
  }

  const verdictEvidence = v?.evidence ?? [];
  const ev = [...new Set([...verdictEvidence, ...e.evidence])].slice(0, 6);

  out.push(
    `${indent}- Evidence: ${ev.map((x) => `\`${x}\``).join(", ")} · raised by ${who(e.raisedBy)}, ${e.isOpen ? "routed past Compliance by its risk card" : `confirmed by ${v ? who(v.by) : "?"}`}${dupes.length ? ` · also raised by ${[...new Set(dupes.map((d) => who(d.raisedBy)))].join(", ")}` : ""}${higher.length ? ` · merged claims of higher severity (unverified): ${higher.map((d) => `${d.id} ${currentSeverity(d)}`).join(", ")}` : ""}`,
    ...decisionLine(seal, e, v, indent)
  );

  const brief = e.brief?.trim();

  if (brief !== undefined && brief !== "") {
    out.push(
      `${indent}- **Technical brief:**`,
      "",
      ...brief
        .split(/\r?\n/u)
        .map((line) => (line.trim() ? `${indent}  ${line}` : "")),
      ""
    );
  }

  return out;
};

const verdictLabel = (i: number) => `#${i + 1}`;

const advisoryLabel = (i: number) => `A${i + 1}`;

/**
 * The dossier as the Directive shows it: `verified` entries Compliance confirmed, the `advisory` list that adds open
 * gate-advised notes never verified, and the label of each entry the mode's advisory cap leaves `displayed`.
 */
export const projectDossier = (mode: Mode, ledger: Ledger) => {
  const verified = ledger.entries
    .filter((e) => e.isConfirmed)
    .map(finding)
    .toSorted(findingOrder);

  const verdict = verified.filter(({ e }) => !e.isAdvisory);

  const advisory = [
    ...verified.filter(({ e }) => e.isAdvisory),
    ...ledger.gateAdvised.map(finding).toSorted(findingOrder),
  ];

  const shown = advisory.slice(0, ADVISORY_CAP[mode]);

  const displayed = new Map<Entry, string>([
    ...verdict.map(({ e }, i) => [e, verdictLabel(i)] as const),
    ...shown.map(({ e }, i) => [e, advisoryLabel(i)] as const),
  ]);

  const leads = unresolved(ledger);

  const merged =
    ledger.entries.filter((e) => e.isDuplicate).length -
    leads.filter((e) => e.isDuplicate).length;

  return {
    advisory,
    displayed,
    leads,
    merged,
    refuted: ledger.entries.filter((e) => e.isRefuted),
    resolved: ledger.entries.filter((e) => e.isResolved),
    shown,
    verdict,
    verified,
  };
};

type Dossier = ReturnType<typeof projectDossier>;

export const renderFindings = (
  seal: Seal,
  who: Who,
  roots: Roots,
  verdict: readonly Finding[],
  panel: Panel | undefined
) =>
  verdict.length
    ? [
        "",
        "### Verdict Findings",
        ...verdict.flatMap((f, i) =>
          renderFinding(seal, who, roots, panel, `${i + 1}. `, f)
        ),
      ]
    : [];

export const renderAdvisory = (
  seal: Seal,
  who: Who,
  roots: Roots,
  { advisory, shown }: Dossier,
  panel: Panel | undefined
) => {
  if (!advisory.length) {
    return [];
  }

  const cap = ADVISORY_CAP[seal.mode];
  const omitted = advisory.length - shown.length;

  const omittedItems = omitted
    ? [
        `_${omitted} more advisory ${omitted === 1 ? "note" : "notes"} beyond the ${seal.mode} cap of ${cap} ${omitted === 1 ? "stays" : "stay"} in the dossier (\`directorate_ledger_list\`)._`,
      ]
    : [];

  return [
    "",
    "### Advisory Notes",
    "_Test gaps, quality items, and claims below the verification bar: non-blocking, and they never set the verdict._",
    ...shown.flatMap((f, i) =>
      renderFinding(seal, who, roots, panel, `${advisoryLabel(i)}. `, f)
    ),
    ...omittedItems,
  ];
};

export const renderRefuted = (who: Who, refuted: readonly Entry[]) => {
  const out: string[] = [];

  const notable = refuted.filter(
    (e) => e.carried !== undefined || !isMinor(currentSeverity(e))
  );

  if (notable.length) {
    out.push(
      "",
      notable.some((e) => e.carried !== undefined)
        ? "### Refuted prior claims and significant candidates"
        : "### Refuted blocking/important candidates (cleared by Compliance)",
      ""
    );

    for (const e of notable) {
      const v = e.verdicts.findLast((x) => isRefuting(x.verdict));
      const prior = e.carried ? ` · ${e.carried.id} → ${e.id}` : "";
      out.push(
        `- ${e.title} — \`${e.anchor.path}:${e.anchor.line}\` (${currentSeverity(e)}, raised by ${who(e.raisedBy)}; refuted by ${decision(who, v)})${prior}`
      );
    }
  }

  return out;
};

export const renderCandidates = (
  seal: Seal,
  who: Who,
  resolved: readonly Entry[],
  leads: readonly Entry[]
) => {
  const out: string[] = [];

  if (resolved.length) {
    out.push("", `### Resolved Since \`${seal.recheckOf}\``);

    for (const e of resolved) {
      const v = e.verdicts.findLast((x) => isResolving(x.verdict));
      out.push(
        `- ${e.title} — was \`${e.anchor.path}:${e.anchor.line}\` (${currentSeverity(e)}, ${e.carried?.id} → ${e.id}${e.carried && !e.carried.wasVerified ? ", previously unverified" : ""}); resolved by ${decision(who, v)}`
      );
    }
  }

  if (leads.length) {
    out.push(
      "",
      "### Unverified Leads",
      "_Filed in the dossier but not cleared by Compliance; hypotheses, not findings._"
    );

    for (const e of leads) {
      const stale =
        e.staleReason !== undefined && e.staleReason !== ""
          ? `; ${e.staleReason}`
          : "";

      const run = currentRun(seal, e);

      const prior = e.carried
        ? `; ${e.carried.wasVerified ? "verified" : "unverified"} as ${e.carried.id} in \`${seal.recheckOf}\`${run ? "" : ", not re-checked by a recorded batch"}`
        : "";

      const duplicate = e.isDuplicate
        ? "; duplicate of an unconfirmed entry"
        : "";

      out.push(
        `- ${e.title} — \`${e.anchor.path}:${e.anchor.line}\` (${currentSeverity(e)}, ${who(e.raisedBy)}${prior}${stale}${duplicate}) · ${e.id}: ${verificationState(seal, e)}`
      );
    }
  }

  return out;
};

/** Per seat: entries it raised, verified entries it raised, and the displayed labels no other seat raised. */
export const renderSeats = (
  ledger: Ledger,
  { displayed, verified }: Dossier,
  panel: Panel | undefined
) => {
  const out: string[] = [];

  if (panel) {
    out.push(
      "",
      "### Directorate Seats",
      "| Seat | Review | Raised | Confirmed | Only this seat |",
      "|---|---|---|---|---|"
    );

    for (const seat of panel.seats) {
      const mine = ledger.entries.filter((e) => panel.seatOf(e) === seat.model);

      const found = verified.filter(
        ({ e }) => panel.raised.get(e.id)?.has(seat.model) === true
      );

      const only = found.flatMap(({ e }) => {
        const label = displayed.get(e);

        return label !== undefined &&
          label !== "" &&
          panel.raised.get(e.id)?.size === 1
          ? [label]
          : [];
      });

      out.push(
        `| ${seatName(seat.model)} | ${seat.status} | ${mine.length} | ${found.length} | ${only.join(" ") || "—"} |`
      );
    }
  }

  return out;
};
