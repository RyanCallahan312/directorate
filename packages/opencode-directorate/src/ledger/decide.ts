import { Match, Result, Schema } from "effect";

import { Compliance, Liaison } from "#agents/agent.ts";
import type { Actor, Agent } from "#agents/agent.ts";
import {
  EntryStatusSchema,
  isConfirming,
  isDuplicating,
  isMinor,
  isResolving,
  SeveritySchema,
  Verdict,
  VerdictKindSchema,
} from "#ledger/entry.ts";
import type { Entry, EntryId, Ledger } from "#ledger/entry.ts";
import type { Anchor } from "#seal/region.ts";

export const RANK = Schema.Record(SeveritySchema, Schema.Int).make({
  blocking: 0,
  important: 1,
  minor: 2,
});

export const currentSeverity = (entry: Entry) => entry.activeSeverity;

export const resolvedTarget = (ledger: Ledger, entry: Entry) =>
  ledger.duplicateRoot(entry);

export const unresolved = (ledger: Ledger) => ledger.unresolvedEntries();

const VerdictClaimSchema = Schema.Struct({
  evidence: Verdict.fields.evidence,
  of: Verdict.fields.of,
  severity: Verdict.fields.severity,
  verdict: Verdict.fields.verdict,
});

type VerdictClaim = typeof VerdictClaimSchema.Type;

const recordsVerdicts = (agent: Agent | undefined): agent is Agent =>
  agent === Liaison || agent === Compliance;

const isAffirming = Schema.is(
  VerdictKindSchema.pick(["confirmed", "resolved"])
);

const affirms = (claim: VerdictClaim) => isAffirming(claim.verdict);

const resolvesOnlyCarried = (entry: Entry, claim: VerdictClaim) =>
  !isResolving(claim.verdict) || entry.carried !== undefined;

const decidesCarriedFinding = (agent: Agent, entry: Entry) =>
  !(entry.carried?.wasVerified === true) || agent === Compliance;

const raisedBy = (by: Actor, entry: Entry) =>
  by.session === entry.raisedBy.session;

const isEligibleDuplicateTarget = Schema.is(
  EntryStatusSchema.pick(["open", "confirmed"])
);

const hidesHigherClaim = (target: Entry, entry: Entry) =>
  RANK[target.activeSeverity] > RANK[entry.activeSeverity];

const refusingAnotherSessionsVerdict = (
  entry: Entry,
  claim: VerdictClaim
): string | undefined => {
  if (!entry.isOpen) {
    return `${entry.id} is ${entry.status}. Only ${Compliance.id} may re-decide a decided entry.`;
  }

  if (entry.raisedBy.role === Liaison && affirms(claim)) {
    return `${entry.id} was raised by ${Liaison.id}; only ${Compliance.id} may ${isResolving(claim.verdict) ? "resolve" : "confirm"} it.`;
  }

  const sev = currentSeverity(entry);

  if (!isMinor(sev)) {
    return `${entry.id} is ${sev}. Any verdict on a blocking or important entry needs ${Compliance.id}; route it there with your evidence.`;
  }

  if (
    isConfirming(claim.verdict) &&
    claim.severity &&
    !isMinor(claim.severity)
  ) {
    return `You may confirm only as minor; route it to ${Compliance.id} to raise its severity.`;
  }

  return undefined;
};

const duplicateError = (
  entry: Entry,
  agent: Agent,
  of: EntryId | undefined,
  ledger: Ledger
): string | undefined => {
  const target = ledger.entryById(of);

  if (!target) {
    return `duplicate needs "of": an existing entry id.`;
  }

  if (target.id === entry.id) {
    return "an entry cannot duplicate itself.";
  }

  if (!isEligibleDuplicateTarget(target.status)) {
    return `${target.id} is ${target.status}; mark duplicates only of open or confirmed entries.`;
  }

  if (target.isAdvisory && !entry.isAdvisory) {
    return `${target.id} is advisory; decide the defect independently.`;
  }

  if (agent === Liaison && hidesHigherClaim(target, entry)) {
    return `${target.id} is ${currentSeverity(target)} and ${entry.id} claims ${currentSeverity(entry)}; merging would hide the higher claim. Route both to ${Compliance.id}.`;
  }

  return undefined;
};

const evidenceError = (verdict: VerdictClaim["verdict"]) =>
  Match.value(verdict).pipe(
    Match.when(
      "refuted",
      () =>
        "refuted needs counterevidence (path:line of the guard, caller, or test that defeats it)."
    ),
    Match.when(
      "resolved",
      () =>
        "resolved needs the lines that fix it (path:line of the new guard, check, or test)."
    ),
    Match.whenOr(
      "confirmed",
      "duplicate",
      () =>
        "a verdict needs at least one deciding evidence reference (path:line)."
    ),
    Match.exhaustive
  );

export class VerdictRefused extends Schema.TaggedError<
  VerdictRefused,
  { readonly brand: unique symbol }
>()("VerdictRefused", { message: Schema.String }) {}

export const nearby = (ledger: Ledger, a: Anchor) =>
  ledger.entries.filter(
    (e) =>
      e.anchor.path === a.path &&
      Math.abs(e.anchor.line - a.line) <= 8 &&
      !e.isRefuted
  );

export const reopen = (entry: Entry, reason: string) =>
  entry.reopenVerification(reason);

export const decide = (ledger: Ledger, entry: Entry) =>
  ledger.recordDecision(entry);

const refusingOwnVerdict = (
  entry: Entry,
  by: Actor,
  claim: VerdictClaim
): string | undefined => {
  if (!raisedBy(by, entry)) {
    return undefined;
  }

  if (affirms(claim)) {
    return `${entry.id} was raised in this session. A different session must ${isResolving(claim.verdict) ? "resolve" : "confirm"} it: ${Compliance.id} for the Liaison's own entries.`;
  }

  if (!entry.isOpen) {
    return `${entry.id} is ${entry.status}; you can only withdraw your own open entries.`;
  }

  return undefined;
};

const refusingCarryVerdict = (
  entry: Entry,
  agent: Agent,
  claim: VerdictClaim
): string | undefined => {
  if (!resolvesOnlyCarried(entry, claim)) {
    return `${entry.id} is new in this review; resolved applies only to findings carried from the review this one re-checks. Refute it instead if it does not hold.`;
  }

  if (!decidesCarriedFinding(agent, entry)) {
    return `${entry.id} carries a verified finding from the earlier review; route it to ${Compliance.id} to decide whether it is still present, resolved, or was wrong.`;
  }

  return undefined;
};

const refusingEvidenceOrTarget = (
  entry: Entry,
  agent: Agent,
  claim: VerdictClaim,
  ledger: Ledger
) => {
  if (!claim.evidence.length) {
    return evidenceError(claim.verdict);
  }

  return isDuplicating(claim.verdict)
    ? duplicateError(entry, agent, claim.of, ledger)
    : undefined;
};

export const adjudicateVerdict = (
  entry: Entry,
  by: Actor,
  claim: VerdictClaim,
  ledger: Ledger
): Result.Result<"allowed", VerdictRefused> => {
  const agent = by.role;

  if (!recordsVerdicts(agent)) {
    return Result.fail(
      new VerdictRefused({
        message: `Only ${Liaison.id} or ${Compliance.id} may record verdicts (you are ${by.agent}).`,
      })
    );
  }

  const refusal =
    refusingCarryVerdict(entry, agent, claim) ??
    refusingOwnVerdict(entry, by, claim) ??
    (agent === Liaison && !raisedBy(by, entry)
      ? refusingAnotherSessionsVerdict(entry, claim)
      : undefined) ??
    refusingEvidenceOrTarget(entry, agent, claim, ledger);

  return refusal === undefined
    ? Result.succeed("allowed")
    : Result.fail(new VerdictRefused({ message: refusal }));
};

export const verdictError = (
  entry: Entry,
  by: Actor,
  claim: VerdictClaim,
  ledger: Ledger
) => {
  const decision = adjudicateVerdict(entry, by, claim, ledger);

  return Result.isFailure(decision) ? decision.failure.message : undefined;
};
