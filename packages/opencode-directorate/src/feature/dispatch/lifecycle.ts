// Dispatches: the Directorate Auditor, Seat, and Compliance runs a review sends out, stored in seal.json's children, as a
// region of the review's state chart: launching → running → completed | failed, and a completed run that works again is
// running again. This module holds the stored record and what readers derive from it; how a run moves between those
// states is the settlement machine's (`settlement.ts`).
import { Schema } from "effect";

import {
  CallIdSchema,
  MessageIdSchema,
  SessionIdSchema,
} from "../../platform/host-id.ts";
import { Time } from "../../platform/stored.ts";
import type { Seal } from "../../seal/record.ts";
import {
  Auditor,
  Compliance,
  DispatchableIdSchema,
  Seat as SeatAgent,
} from "../agents/agent.ts";
import type { Actor } from "../agents/agent.ts";
import { entryIdsIn, isAnswered } from "../ledger/entry.ts";
import type { Ledger } from "../ledger/entry.ts";

const opt = Schema.optional;

/** A follow-up's prompt as it moves through the child session's inbox: queued as `inbox`, then delivered. */
const FollowUpSchema = Schema.Struct({
  delivered: opt(Schema.Boolean),
  inbox: opt(MessageIdSchema),
});

/** A dispatch's state, as seal.json names it. */
const DispatchStatusSchema = Schema.Literals([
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

/** How the subagent tool says its child is doing when it returns. */
export const ReturnStatusSchema = DispatchStatusSchema.pick([
  "running",
  "completed",
  "failed",
]);

/**
 * One run the Liaison sends out in this review, stored in seal.json's children. Every status round-trips the same fields:
 * a run that never linked its session can still complete, and a follow-up keeps its inbox record.
 */
export class Dispatch extends Schema.Class<
  Dispatch,
  { readonly brand: unique symbol }
>("directorate/Dispatch")({
  /** The agent it runs: an Auditor, Seat, or Compliance. */
  agent: DispatchableIdSchema,
  call: CallIdSchema,
  /** The human-readable part of the OpenCode child session's title. */
  description: opt(Schema.String),
  /** When it ended: every transition to completed or failed sets it, and none to launching or running keeps it. */
  endedAt: opt(Time),
  /** A follow-up to an existing child session: a new run of it, or joined to its running one. */
  followUp: opt(FollowUpSchema),
  /** The model the launch named, which for a Directorate Seat is its seat. */
  model: opt(Schema.String),
  prompt: Schema.String,
  session: opt(SessionIdSchema),
  startedAt: Time,
  status: DispatchStatusSchema,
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
export const isRunning = (c: Dispatch) => isRunningStatus(c.status);
export const isCompleted = (c: Dispatch) => isCompletedStatus(c.status);
export const isFailed = (c: Dispatch) => isFailedStatus(c.status);
export const isTerminal = (c: Dispatch) => isTerminalStatus(c.status);

export const outstandingDispatches = (seal: Seal) =>
  seal.children.filter(isOutstanding);

/** One per child session (its latest run), since a follow-up joined to a running child shares its session. */
export const perSession = (runs: readonly Dispatch[]) => [
  ...new Map(runs.map((x) => [x.session ?? x.call, x])).values(),
];

export const dispatchQuestion = (c: Pick<Dispatch, "prompt">) =>
  c.prompt
    .split("\n")
    .find((l) => /^(?:question|entries):/iu.test(l.trim()))
    ?.trim()
    .replace(/^(?:question|entries):\s*/iu, "") ?? c.prompt.slice(0, 160);

/** A panel seat as readers see it: the model without its provider. */
export const seatName = (model: string) => model.slice(model.indexOf("/") + 1);

/** A dispatch as readers see it: a Seat by its model, anyone else by role. */
export const dispatchName = (c: Pick<Dispatch, "agent" | "model">) =>
  SeatAgent.is(c.agent) && c.model ? seatName(c.model) : c.agent;

/** Whoever raised or decided something, named as `dispatchName` names them. */
export const actorName = (seal: Seal, a: Actor) => {
  const c = seal.children.find((x) => x.session === a.session);

  return c ? dispatchName(c) : a.agent;
};

/** A panel seat's status as the report shows it: a dispatch's, partial, or not launched. */
const SeatStatusSchema = Schema.Literals([
  ...DispatchStatusSchema.literals,
  "partial",
  "not launched",
]);

type SeatStatus = typeof SeatStatusSchema.Type;

/** A seat whose completed run did not read every region. */
export const isPartialSeat = Schema.is(SeatStatusSchema.pick(["partial"]));

/** A seat one of whose finished runs read every region. */
export const isCompletedSeat = Schema.is(SeatStatusSchema.pick(["completed"]));

/** A seat's status as the report shows it: completed, partial (a run completed but did not read everything), or its latest run's. */
const seatStatus = (
  done: boolean,
  partial: boolean,
  latest: Dispatch | undefined
): SeatStatus => {
  if (done) {
    return "completed";
  }

  if (partial) {
    return "partial";
  }

  return latest?.status ?? "not launched";
};

/**
 * A seat completes only if one of its finished sessions read the entire current generation. It is missing (the next
 * launch may take it) unless it completed or its latest run is still going.
 */
export const panelSeats = (seal: Seal) =>
  (seal.panel ?? []).map((model) => {
    const runs = seal.children.filter(
      (c) => SeatAgent.is(c.agent) && c.model === model
    );

    const completed = runs.filter(isCompleted);

    const unread = Math.min(
      seal.regions.length,
      ...completed.map(
        (c) =>
          seal.regions.filter(
            (r) => !c.session || !r.readBy.includes(c.session)
          ).length
      )
    );

    const latest = runs.at(-1);
    const going = latest !== undefined && isOutstanding(latest);
    const done = completed.length > 0 && unread === 0;

    const status = seatStatus(done, completed.length > 0 && !going, latest);

    return {
      missing: !done && !going,
      model,
      runs,
      sessions: new Set(runs.flatMap((c) => (c.session ? [c.session] : []))),
      status,
      unread,
    };
  });

/**
 * The next seat a Directorate Seat launch takes: the first with no run that is launching, running, or completed. With
 * no regions there is nothing to review, so no seat is missing.
 */
export const missingSeats = (seal: Seal) =>
  seal.regions.length ? panelSeats(seal).filter((s) => s.missing) : [];

export const openSeat = (seal: Seal) => missingSeats(seal)[0]?.model;

const dispatchKey = (c: Dispatch) =>
  `${c.agent}\0${c.model ?? ""}\0${dispatchQuestion(c)}`;

/** A Compliance run is answered once every entry on its entries line is decided, whichever run decided it. */
const decided = (c: Dispatch, ledger: Ledger) => {
  if (!Compliance.is(c.agent) || !/^entries:/imu.test(c.prompt)) {
    return false;
  }

  const ids = entryIdsIn(dispatchQuestion(c));

  return (
    ids.length > 0 &&
    ids.every((id) => ledger.entries.some((e) => e.id === id && !e.isOpen))
  );
};

/** An Auditor question as an `answered` note names it: the `question:` line, with or without its label. */
export const questionText = (text: string) =>
  text.trim().replace(/^question:\s*/iu, "");

/** An Auditor run whose question the Liaison recorded as answered itself. */
const answered = (c: Dispatch, ledger: Ledger) =>
  Auditor.is(c.agent) &&
  ledger.notes.some(
    (n) => isAnswered(n.kind) && questionText(n.text) === dispatchQuestion(c)
  );

/**
 * Failed dispatches whose question no later run of the same agent (and model) completed or the Liaison answered, or
 * whose entries stay open.
 */
export const failedDispatches = (seal: Seal, ledger: Ledger) => {
  const done = new Set<string>();

  return seal.children
    .toReversed()
    .filter((c) => {
      if (isCompleted(c)) {
        done.add(dispatchKey(c));
      }

      return (
        isFailed(c) &&
        !done.has(dispatchKey(c)) &&
        !decided(c, ledger) &&
        !answered(c, ledger)
      );
    })
    .toReversed();
};

/** The questions the Auditor runs among `runs` asked. */
const auditorQuestions = (runs: readonly Dispatch[]) =>
  runs.flatMap((c) => (Auditor.is(c.agent) ? [dispatchQuestion(c)] : []));

/** The questions of failed Auditor runs no later run completed and the Liaison has not answered. */
export const failedAuditorQuestions = (seal: Seal, ledger: Ledger) =>
  auditorQuestions(failedDispatches(seal, ledger));

/** Auditor questions a review left unanswered: still running when it closed, or failed and never answered. */
export const unansweredQuestions = (seal: Seal, ledger: Ledger) => [
  ...new Set([
    ...auditorQuestions(outstandingDispatches(seal)),
    ...failedAuditorQuestions(seal, ledger),
  ]),
];

export const launchTitle = (
  launch: Pick<Dispatch, "description" | "agent" | "call">
) => `${launch.description ?? launch.agent} · ${launch.call}`;

const FOLLOW_UP_MARKER = "\n\n[Directorate follow-up: ";

/** OpenCode's subagent tool forwards the prompt text, but not the parent tool call ID. */
export const followUpPrompt = (c: Pick<Dispatch, "call" | "prompt">) =>
  `${c.prompt}${FOLLOW_UP_MARKER}${c.call}]`;

/** A cheap prefilter: only text carrying the follow-up marker can match a run's prompt in the child's inbox. */
export const mayBeFollowUp = (text: string) => text.includes(FOLLOW_UP_MARKER);
