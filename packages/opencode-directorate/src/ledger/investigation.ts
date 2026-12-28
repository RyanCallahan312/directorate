import { Schema } from "effect";

import { Compliance, Liaison } from "#agents/agent.ts";
import type { Actor } from "#agents/agent.ts";
import { isOutstanding, isDispatchRunning } from "#dispatch/run.ts";
import type { Dispatch } from "#dispatch/run.ts";
import { entryIdsIn, isMinor } from "#ledger/entry.ts";
import type { Entry, Investigation } from "#ledger/entry.ts";
import type { CallId } from "#platform/host-id.ts";
import type { Seal } from "#seal/record.ts";

export class AssignmentRefused extends Schema.TaggedError<
  AssignmentRefused,
  { readonly brand: unique symbol }
>()("AssignmentRefused", { message: Schema.String }) {}

export const assigned = (run: Dispatch, entry: Entry) =>
  run.verification?.some(
    (t) => t.id === entry.id && t.revision === entry.revision
  ) === true;

export const currentRun = (seal: Seal, entry: Entry) =>
  seal.children.findLast((run) => assigned(run, entry));

export const activeAssignment = (seal: Seal, actor: Actor, call: CallId) =>
  actor.role === Compliance
    ? seal.children.find(
        (run) =>
          run.call === call &&
          run.session === actor.session &&
          Compliance.is(run.agent) &&
          isDispatchRunning(run) &&
          (!run.followUp || run.followUp.delivered === true) &&
          run.verification !== undefined
      )
    : undefined;

export const returnedFor = (seal: Seal, entry: Entry, run: Dispatch) =>
  entry.investigations?.findLast(
    (record) =>
      record.seal === seal.id &&
      record.call === run.call &&
      record.id === entry.id &&
      record.revision === entry.revision
  );

export const checkAssignment = (
  seal: Seal,
  actor: Actor,
  entry: Entry,
  call?: CallId
) => {
  if (call === undefined) {
    const bound =
      actor.role === Compliance &&
      seal.children.some(
        (run) =>
          run.verification !== undefined &&
          (run.session === actor.session ||
            run.verification.some((t) => t.id === entry.id))
      );

    return bound
      ? new AssignmentRefused({
          message: "Pass the verification call from your current assignment.",
        })
      : undefined;
  }

  const run = activeAssignment(seal, actor, call);

  return run &&
    currentRun(seal, entry) === run &&
    !returnedFor(seal, entry, run)
    ? undefined
    : new AssignmentRefused({
        message: `No active assignment for ${entry.id} at this revision and call.`,
      });
};

export const describeSearch = ({ search }: Investigation) =>
  search
    ? `Checked: ${search.checked}${search.evidence.length ? ` [${search.evidence.join(", ")}]` : ""}. Missing: ${search.missing} Next (${search.source}): ${search.next}`
    : "Not reached.";

export const verificationState = (seal: Seal, entry: Entry) => {
  if (entry.isDuplicate) {
    return `depends on ${entry.latestDuplicateTarget ?? "unknown root"}`;
  }

  const run = currentRun(seal, entry);

  if (!run) {
    const unbound = seal.children.findLast(
      (child) =>
        Compliance.is(child.agent) &&
        child.verification === undefined &&
        entryIdsIn(child.prompt).some((id) => id === entry.id)
    );

    if (unbound) {
      return `unbound legacy handoff (${unbound.status}) · assignment uncertain; inspect the handoff`;
    }

    const local =
      isMinor(entry.activeSeverity) &&
      entry.carried?.wasVerified !== true &&
      entry.raisedBy.role !== Liaison;

    return `unassigned · ${local ? "Liaison may decide" : "route to Compliance"}`;
  }

  const record = returnedFor(seal, entry, run);

  if (record) {
    return record.search
      ? `needs evidence · ${describeSearch(record)}`
      : "not reached · reassign";
  }

  return isOutstanding(run)
    ? "in progress"
    : `unaccounted for (${run.status} without a decision or return) · check the handoff`;
};
