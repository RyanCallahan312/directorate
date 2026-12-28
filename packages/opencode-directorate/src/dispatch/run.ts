import { Schema } from "effect";

import { DispatchableIdSchema, SeatAgent } from "#agents/agent.ts";
import type { Actor } from "#agents/agent.ts";
import { LensSchema, VerificationTargetSchema } from "#ledger/entry.ts";
import {
  CallIdSchema,
  MessageIdSchema,
  SessionIdSchema,
} from "#platform/host-id.ts";
import { Time } from "#platform/stored.ts";
import type { Seal } from "#seal/record.ts";

const opt = Schema.optional;

const FollowUpSchema = Schema.Struct({
  delivered: opt(Schema.Boolean),
  inbox: opt(MessageIdSchema),
});

export const DispatchStatusSchema = Schema.Literals([
  "launching",
  "running",
  "completed",
  "failed",
]);

export const TerminalStatusSchema = DispatchStatusSchema.pick([
  "completed",
  "failed",
]);

export type TerminalStatus = typeof TerminalStatusSchema.Type;

export const ReturnStatusSchema = DispatchStatusSchema.pick([
  "running",
  "completed",
  "failed",
]);

export class Dispatch extends Schema.Class<
  Dispatch,
  { readonly brand: unique symbol }
>("directorate/Dispatch")({
  agent: DispatchableIdSchema,
  call: CallIdSchema,
  description: opt(Schema.String),
  endedAt: opt(Time),
  followUp: opt(FollowUpSchema),
  /** The one lens a specialist was dispatched with; never more than one. */
  lens: opt(LensSchema),
  model: opt(Schema.String),
  prompt: Schema.String,
  session: opt(SessionIdSchema),
  startedAt: Time,
  status: DispatchStatusSchema,
  verification: opt(Schema.NonEmptyArray(VerificationTargetSchema)),
}) {}

const isLaunchingStatus = Schema.is(DispatchStatusSchema.pick(["launching"]));

export const isRunningStatus = Schema.is(
  DispatchStatusSchema.pick(["running"])
);

const isCompletedStatus = Schema.is(DispatchStatusSchema.pick(["completed"]));

export const isFailedStatus = Schema.is(DispatchStatusSchema.pick(["failed"]));

const isOutstandingStatus = Schema.is(
  DispatchStatusSchema.pick(["launching", "running"])
);

const isTerminalStatus = Schema.is(TerminalStatusSchema);

export const isOutstanding = (c: Dispatch) => isOutstandingStatus(c.status);
export const isLaunching = (c: Dispatch) => isLaunchingStatus(c.status);
export const isDispatchRunning = (c: Dispatch) => isRunningStatus(c.status);
export const isCompleted = (c: Dispatch) => isCompletedStatus(c.status);
export const isDispatchFailed = (c: Dispatch) => isFailedStatus(c.status);
export const isTerminal = (c: Dispatch) => isTerminalStatus(c.status);

export const outstandingDispatches = (seal: Seal) =>
  seal.children.filter(isOutstanding);

export const perSession = (runs: readonly Dispatch[]) => [
  ...new Map(runs.map((x) => [x.session ?? x.call, x])).values(),
];

export const dispatchQuestion = (
  c: Pick<Dispatch, "prompt" | "verification">
) =>
  c.verification
    ? `[${c.verification.map((t) => t.id).join(", ")}]`
    : (c.prompt
        .split("\n")
        .find((l) => /^(?:question|entries):/iu.test(l.trim()))
        ?.trim()
        .replace(/^(?:question|entries):\s*/iu, "") ?? c.prompt.slice(0, 160));

export const seatName = (model: string) => model.slice(model.indexOf("/") + 1);

export const dispatchName = (c: Pick<Dispatch, "agent" | "model">) =>
  SeatAgent.is(c.agent) && c.model !== undefined && c.model !== ""
    ? seatName(c.model)
    : c.agent;

export const actorName = (seal: Seal, a: Actor) => {
  const c = seal.children.find((x) => x.session === a.session);

  return c ? dispatchName(c) : a.agent;
};

export const launchTitle = (
  launch: Pick<Dispatch, "description" | "agent" | "call">
) => `${launch.description ?? launch.agent} · ${launch.call}`;

const FOLLOW_UP_MARKER = "\n\n[Directorate follow-up: ";

export const followUpPrompt = (c: Pick<Dispatch, "call" | "prompt">) =>
  `${c.prompt}${FOLLOW_UP_MARKER}${c.call}]`;

export const mayBeFollowUp = (text: string) => text.includes(FOLLOW_UP_MARKER);
