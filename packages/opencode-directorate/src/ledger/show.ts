import { DateTime, Schema } from "effect";

import { actorName } from "#dispatch/run.ts";
import { currentSeverity } from "#ledger/decide.ts";
import { Entry } from "#ledger/entry.ts";
import type { Ledger, Verdict } from "#ledger/entry.ts";
import { describeSearch } from "#ledger/investigation.ts";
import { isLocked } from "#review/window.ts";
import { coverageSummary } from "#seal/coverage.ts";
import type { Seal } from "#seal/record.ts";

const SEALS_LISTED = 10;

const sealStatus = (seal: Seal, now: DateTime.Utc) => {
  if (seal.reportedAt) {
    return seal.abandoned === true ? "reported (abandoned)" : "reported";
  }

  if (seal.abandoned === true) {
    return "abandoned";
  }

  if (seal.halted === true) {
    return "interrupted";
  }

  const active = seal.planning ? "awaiting confirmation" : "open";

  return isLocked(seal.window.phaseAt(now)) ? "expired" : active;
};

export const sealIndex = (seals: readonly Seal[], now: DateTime.Utc) => {
  const recent = seals.slice(0, SEALS_LISTED);

  if (!recent.length) {
    return "No Directorate seals found for this repository.";
  }

  const [latest] = seals
    .filter((s) => s.reportedAt !== undefined && !s.planning)
    .toSorted(
      (a, b) =>
        (b.reportedAt?.epochMilliseconds ?? 0) -
        (a.reportedAt?.epochMilliseconds ?? 0)
    );

  return [
    latest
      ? `Latest reported seal (re-check this one): \`${latest.id}\`, reported ${DateTime.formatIso(latest.reportedAt ?? latest.createdAt)}.`
      : "No reported seal for this repository.",
    "",
    ...recent.map(
      (s) =>
        `- \`${s.id}\` ${s.profile?.name ?? s.mode} · ${s.description} · created ${DateTime.formatIso(s.createdAt)} · ${sealStatus(s, now)}`
    ),
  ].join("\n");
};

const carried = (seal: Seal, e: Entry) =>
  e.carried
    ? ` · carried: ${e.carried.status} as ${e.carried.id} in ${seal.recheckOf}`
    : "";

const earlierVerdict = (v: Verdict) => {
  const details = [
    v.rationale.trim(),
    v.evidence.length ? `[${v.evidence.join(", ")}]` : "",
  ]
    .filter(Boolean)
    .join(" ");

  return `${v.verdict} by ${v.by.agent}${details ? `: ${details}` : ""}`;
};

export const entryRow = (seal: Seal, e: Entry, brief: boolean) =>
  brief
    ? `- ${e.id} [${e.status}] ${currentSeverity(e)} · ${e.title} — ${e.anchor.path}:${e.anchor.line} · by ${actorName(seal, e.raisedBy)}${carried(seal, e)}`
    : [
        `### ${e.id} [${e.status}] ${currentSeverity(e)} ${e.kind} · ${e.lens} · ${e.title}`,
        `anchor: ${e.anchor.path}:${e.anchor.line}${e.anchor.endLine === e.anchor.line ? "" : `-${e.anchor.endLine}`} (${e.anchor.side} side) · raised by ${actorName(seal, e.raisedBy)}${carried(seal, e)}${e.staleReason !== undefined && e.staleReason !== "" ? `\nSTALE: ${e.staleReason}` : ""}`,
        `quote:\n\`\`\`\n${e.quote}\n\`\`\``,
        `trigger: ${e.trigger}`,
        `consequence: ${e.consequence}`,
        e.risk
          ? `risk: ${e.risk.impact} · ${e.risk.triggerRealism} · ${e.risk.blastRadius}${e.risk.rootCause !== undefined && e.risk.rootCause !== "" ? ` · root cause: ${e.risk.rootCause}` : ""}${e.isGateAdvised ? " · advisory (no Compliance decision needed)" : ""}`
          : "",
        `evidence: ${e.evidence.join(", ")}`,
        e.fix !== undefined && e.fix !== "" ? `fix: ${e.fix}` : "",
        e.brief !== undefined && e.brief !== "" ? `brief: ${e.brief}` : "",
        ...(e.investigations ?? []).map(
          (record) =>
            `Investigation (${record.seal === seal.id ? "this review" : `history from ${record.seal}`}, ${record.id}, call ${record.call}): ${describeSearch(record)}`
        ),
        e.verdicts.length
          ? `verdicts:\n${e.verdicts.map((v) => `- ${v.verdict}${v.severity ? ` (${v.severity})` : ""}${v.of ? ` of ${v.of}` : ""} by ${v.by.agent}: ${v.rationale} [${v.evidence.join(", ")}]`).join("\n")}`
          : "",
        e.history !== undefined && e.history.length > 0
          ? `earlier verdicts (before the code changed): ${e.history.map(earlierVerdict).join(", ")}`
          : "",
      ]
        .filter(Boolean)
        .join("\n");

export const sealHeader = (seal: Seal, ledger: Ledger, now: DateTime.Utc) => {
  const cov = coverageSummary(seal);

  return `seal ${seal.id} · ${seal.profile?.name ?? seal.mode} · base ${seal.baseLabel} · head ${seal.headLabel} · read ${cov.read}/${cov.total} · notes ${ledger.notes.length} · ${sealStatus(seal, now)}`;
};

const LedgerDisplaySchema = Schema.Struct({
  brief: Schema.Boolean,
  now: Schema.DateTimeUtc,
  picked: Schema.Array(Entry),
});

export const ledgerShown = (
  seal: Seal,
  ledger: Ledger,
  { brief, now, picked }: typeof LedgerDisplaySchema.Type
) =>
  `${sealHeader(seal, ledger, now)}\n\n${picked.map((e) => entryRow(seal, e, brief)).join(brief ? "\n" : "\n\n") || "No entries."}`;
