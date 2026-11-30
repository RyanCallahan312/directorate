import type { Session } from "@opencode/schema/session";
import type { SessionMessage } from "@opencode/schema/session-message";
import { DateTime, Equal, Schema } from "effect";

import type { MessageId, SessionId } from "../../platform/host-id.ts";
import {
  createdAt,
  isSucceeded,
  isUserInput,
  turns,
} from "../../platform/platform.ts";
import {
  Dispatch,
  followUpPrompt,
  isCompleted,
  isFailedStatus,
  isLaunching,
  isRunning,
  isRunningStatus,
  isTerminal,
} from "./lifecycle.ts";
import type { TerminalStatus } from "./lifecycle.ts";
import { EndMarkerSchema, RunEndSchema } from "./protocol.ts";
import type { EndMarker, Reread, ReturnEventSchema } from "./protocol.ts";

/** An end that settles follow-ups already delivered. */
const settlesDelivered = Schema.is(
  EndMarkerSchema.pick(["execution", "record"])
);

/** An end read from the host's record after a reload. */
export const isRecordEnd = Schema.is(EndMarkerSchema.pick(["record"]));

/** What the host showed of a session in its record `info` and its history `messages`. */
export const sighted = (
  info: Session.Info,
  messages: readonly SessionMessage.Info[]
) => ({
  busy: info.time.busy,
  ended: turns(messages.slice(-1)).length > 0,
  idle: info.time.idle,
  last: messages.at(-1)?.id,
});

/**
 * A recovery read is still the session's latest word: the end it read is the session's last message, unless a restart
 * orphaned the turn, and the host still shows it, with no execution begun or ended since. Times alone cannot tell
 * either: the host stamps each end past the last, even within one millisecond, so an execution that began in that
 * millisecond can follow an end yet look older than it, or leave the times as they were. Every execution leaves
 * messages, so the history's last message must be the same one (or none, both times). A history the host could not
 * read again proves nothing. A live event (no read) always stands.
 */
export const stands = (seen: Reread | undefined) =>
  seen === undefined ||
  ((seen.orphaned || seen.read.ended) &&
    seen.again !== undefined &&
    seen.read.last === seen.again.last &&
    Equal.equals(seen.read.busy, seen.again.busy) &&
    Equal.equals(seen.read.idle, seen.again.idle));

// ---------- Follow-up evidence: kept apart from the run's status ----------

/** A follow-up whose prompt has not been seen in the child's inbox yet. */
export const unqueued = (run: Dispatch) =>
  run.followUp !== undefined && run.followUp.inbox === undefined;

/** A follow-up still queued in the child's inbox as `inbox`. */
export const queuedAs = (run: Dispatch, inbox: MessageId) =>
  run.followUp?.inbox === inbox && !run.followUp.delivered;

/** A follow-up whose prompt left the inbox and reached the child. */
export const delivered = (run: Dispatch) => run.followUp?.delivered === true;

/**
 * An execution end is evidence for `run`: it ended in the run's session, after the run began, or, for a follow-up, after
 * its prompt was delivered. An execution can drain several delivered prompts, but never settles one still in the inbox.
 */
export const endsRun = (
  run: Dispatch,
  session: SessionId,
  endedAt: DateTime.Utc,
  marker: EndMarker
) =>
  run.session === session &&
  (run.followUp
    ? settlesDelivered(marker) && delivered(run)
    : DateTime.toEpochMillis(run.startedAt) <= DateTime.toEpochMillis(endedAt));

/** The promoted user input that delivered a follow-up: its exact inbox id, or its exact prompt after the run began. */
export const promotedInput = (
  run: Dispatch,
  messages: readonly SessionMessage.Info[]
) => {
  const inbox = run.followUp?.inbox;

  const input = messages.findIndex(
    (message) =>
      isUserInput(message) &&
      (inbox
        ? message.id === inbox
        : message.text === followUpPrompt(run) &&
          createdAt(message) >= DateTime.toEpochMillis(run.startedAt))
  );

  const found = messages[input];

  if (!found) {
    return;
  }

  // A promoted follow-up belongs to the first terminal marker after that exact input.
  const [turn] = turns(messages.slice(input + 1));

  return {
    ended:
      turn &&
      RunEndSchema.make({
        endedAt: turn.time.created,
        status: isSucceeded(turn.outcome) ? "completed" : "failed",
      }),
    inbox: found.id,
  };
};

/** The state a run's stored status names; every decision enters the state of the run it produced. */
export const enter = (run: Dispatch) => {
  const context = { run };

  if (isLaunching(run)) {
    return { context, target: "#dispatch.outstanding.launching" } as const;
  }

  if (isRunning(run)) {
    return { context, target: "#dispatch.outstanding.running" } as const;
  }

  return isCompleted(run)
    ? ({ context, target: "#dispatch.completed" } as const)
    : ({ context, target: "#dispatch.failed" } as const);
};

/** The run's session's execution ended as `status` at `endedAt`. */
export const ended = (
  run: Dispatch,
  status: TerminalStatus,
  endedAt: DateTime.Utc
) => enter(new Dispatch({ ...run, endedAt, status }));

/**
 * The subagent tool returned for this run's call, naming the child's session and how it ended. Failure wins; an outcome
 * the session events already recorded is never undone by a background "running".
 */
export const returnedRun = (
  run: Dispatch,
  event: typeof ReturnEventSchema.Type
) => {
  if (run.call !== event.call) {
    return;
  }

  const linked = event.session ?? run.session;
  const sameSession = linked === run.session;
  const settled = sameSession && isTerminal(run);

  const status =
    isFailedStatus(event.outcome) || !settled ? event.outcome : run.status;

  if (sameSession && run.status === status) {
    return;
  }

  return enter(
    new Dispatch({
      ...run,
      endedAt: isRunningStatus(status)
        ? undefined
        : ((sameSession ? run.endedAt : undefined) ?? event.endedAt),
      session: linked,
      status,
    })
  );
};
