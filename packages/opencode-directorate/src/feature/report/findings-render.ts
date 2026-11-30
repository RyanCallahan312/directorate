import { Schema } from "effect";

import type { Seal } from "../../seal/record.ts";
import { isBaseSide } from "../../seal/region.ts";
import type { Actor } from "../agents/agent.ts";
import { panelSeats, seatName } from "../dispatch/lifecycle.ts";
import { currentSeverity, RANK, resolvedTarget } from "../ledger/decide.ts";
import {
  isConfirming,
  isMinor,
  isRefuting,
  isResolving,
  SeveritySchema,
} from "../ledger/entry.ts";
import type { Entry, EntryId, Ledger, Verdict } from "../ledger/entry.ts";

const SEV_LABEL = Schema.Record(SeveritySchema, Schema.String).make({
  blocking: "Blocking",
  important: "Important",
  minor: "Minor",
});

/**
 * Each entry's root (itself, or the entry a duplicate finally points at; undefined for a cycle or a missing target), and
 * each root's duplicates by the root's id, in ledger order.
 */
export const rootsOf = (ledger: Ledger) => {
  const root = new Map(
    ledger.entries.map((e) => [e, resolvedTarget(ledger, e)] as const)
  );

  const duplicates = Map.groupBy(
    ledger.entries.filter((e) => e.isDuplicate),
    (d) => root.get(d)?.id
  );

  return { duplicates, root };
};

type Roots = ReturnType<typeof rootsOf>;

/** For each confirmed entry, the panel seats that raised it or a duplicate of it. */
export const seatsRaising = (seal: Seal, ledger: Ledger, roots: Roots) => {
  const seats = panelSeats(seal);

  const seatOf = (e: Entry) =>
    seats.find((s) => s.sessions.has(e.raisedBy.session))?.model;

  const raised = new Map<EntryId, Set<string>>();

  for (const e of ledger.entries) {
    const root = roots.root.get(e);
    const seat = seatOf(e);

    if (root && seat) {
      raised.set(root.id, (raised.get(root.id) ?? new Set()).add(seat));
    }
  }

  return { raised, seatOf, seats };
};

export const findingOrder = (a: Finding, b: Finding) =>
  RANK[a.sev] - RANK[b.sev] ||
  a.e.anchor.path.localeCompare(b.e.anchor.path) ||
  a.e.anchor.line - b.e.anchor.line;

const origin = (entry: Entry, recheckOf: string | undefined): string => {
  if (!recheckOf) {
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

/** A confirmed entry and the severity it was confirmed at. */
export const finding = (e: Entry) => ({ e, sev: currentSeverity(e) });

type Finding = ReturnType<typeof finding>;

type Panel = ReturnType<typeof seatsRaising>;

/** How the report names whoever raised or decided an entry. */
type Who = (actor: Actor) => string;

/** Who decided an entry and on what: "<who>: <rationale> <evidence>", or "?" for who when no verdict decided it. */
const decision = (who: Who, v: Verdict | undefined) =>
  `${v ? who(v.by) : "?"}: ${v?.rationale ?? ""} ${v?.evidence.map((x) => `\`${x}\``).join(", ") ?? ""}`.trimEnd();

export const renderFindings = (
  seal: Seal,
  who: Who,
  roots: Roots,
  confirmed: readonly Finding[],
  panel: Panel | undefined
) => {
  const out: string[] = [];

  if (confirmed.length) {
    out.push("", "### Verified Findings");

    for (const [i, { e, sev }] of confirmed.entries()) {
      const loc =
        e.anchor.line === e.anchor.endLine
          ? `${e.anchor.path}:${e.anchor.line}`
          : `${e.anchor.path}:${e.anchor.line}-${e.anchor.endLine}`;

      const v = e.verdicts.findLast((x) => isConfirming(x.verdict));

      const dupes = roots.duplicates.get(e.id) ?? [];

      const higher = dupes.filter((d) => RANK[currentSeverity(d)] < RANK[sev]);
      const seats = panel?.raised.get(e.id);
      const marker = `${i + 1}. `;
      const indent = " ".repeat(marker.length);
      out.push(
        `${marker}**[${SEV_LABEL[sev]}] ${e.title}** — \`${loc}\`${isBaseSide(e.anchor.side) ? " (base side)" : ""} · ${e.kind} · ${e.lens}${panel ? ` · seats ${seats?.size ?? 0}/${panel.seats.length}` : ""}${origin(e, seal.recheckOf)}`,
        `${indent}- **Trigger:** ${e.trigger}`,
        `${indent}- **Consequence:** ${e.consequence}`
      );

      if (e.fix) {
        out.push(`${indent}- **Fix:** ${e.fix}`);
      }

      const ev = [...new Set([...(v?.evidence ?? []), ...e.evidence])].slice(
        0,
        6
      );

      out.push(
        `${indent}- Evidence: ${ev.map((x) => `\`${x}\``).join(", ")} · raised by ${who(e.raisedBy)}, confirmed by ${v ? who(v.by) : "?"}${dupes.length ? ` · also raised by ${[...new Set(dupes.map((d) => who(d.raisedBy)))].join(", ")}` : ""}${higher.length ? ` · merged claims of higher severity (unverified): ${higher.map((d) => `${d.id} ${currentSeverity(d)}`).join(", ")}` : ""}`
      );
      const brief = e.brief?.trim();

      if (brief) {
        out.push(
          `${indent}- **Technical brief:**`,
          "",
          ...brief
            .split(/\r?\n/u)
            .map((line) => (line.trim() ? `${indent}  ${line}` : "")),
          ""
        );
      }
    }
  }

  return out;
};

export const renderRefuted = (who: Who, refuted: readonly Entry[]) => {
  const out: string[] = [];
  const notable = refuted.filter((e) => !isMinor(currentSeverity(e)));

  if (notable.length) {
    out.push(
      "",
      "### Refuted blocking/important candidates (cleared by Compliance)",
      ""
    );

    for (const e of notable) {
      const v = e.verdicts.findLast((x) => isRefuting(x.verdict));
      out.push(
        `- ${e.title} — \`${e.anchor.path}:${e.anchor.line}\` (${currentSeverity(e)}, raised by ${who(e.raisedBy)}; refuted by ${decision(who, v)})`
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
        `- ${e.title} — was \`${e.anchor.path}:${e.anchor.line}\` (${currentSeverity(e)}, ${e.carried?.id}${e.carried && !e.carried.wasVerified ? ", previously unverified" : ""}); resolved by ${decision(who, v)}`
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
      const stale = e.staleReason ? `; ${e.staleReason}` : "";

      const prior = e.carried
        ? `; ${e.carried.wasVerified ? "verified" : "unverified"} as ${e.carried.id} in \`${seal.recheckOf}\`, not re-checked`
        : stale;

      const duplicate = e.isDuplicate
        ? "; duplicate of an unconfirmed entry"
        : "";

      out.push(
        `- ${e.title} — \`${e.anchor.path}:${e.anchor.line}\` (${currentSeverity(e)}, ${who(e.raisedBy)}${prior}${duplicate})`
      );
    }
  }

  return out;
};

export const renderSeats = (
  ledger: Ledger,
  confirmed: readonly Finding[],
  panel: Panel | undefined
) => {
  const out: string[] = [];

  if (panel) {
    // Per seat: what it raised, how much of that was confirmed, and the confirmed findings no other seat raised.
    out.push(
      "",
      "### Directorate Seats",
      "| Seat | Review | Raised | Confirmed | Only this seat |",
      "|---|---|---|---|---|"
    );

    for (const seat of panel.seats) {
      const mine = ledger.entries.filter((e) => panel.seatOf(e) === seat.model);

      const found = confirmed.filter(({ e }) =>
        panel.raised.get(e.id)?.has(seat.model)
      );

      const only = found.filter(({ e }) => panel.raised.get(e.id)?.size === 1);
      out.push(
        `| ${seatName(seat.model)} | ${seat.status} | ${mine.length} | ${found.length} | ${only.map(({ e }) => `#${confirmed.findIndex((x) => x.e === e) + 1}`).join(" ") || "—"} |`
      );
    }
  }

  return out;
};
