import type { Session } from "@opencode/schema/session";
import type { SessionMessage } from "@opencode/schema/session-message";
import { DateTime, Equal } from "effect";

import type { MessageId, SessionId } from "../../platform/host-id.ts";
import {
  hostIdleMessages,
  hostMessageCreatedAt,
  isHostOutcomeSucceeded,
  isUserInput,
} from "../../platform/platform.ts";
import {
  Dispatch,
  followUpPrompt,
  isFailedStatus,
  isRunningStatus,
  isTerminal,
  launchTitle,
} from "./lifecycle.ts";
import type { TerminalStatus } from "./lifecycle.ts";
import { isExecutionEnd, RunEndSchema } from "./protocol.ts";
import type {
  EndEvidence,
  Reread,
  SettlementEventSchemas,
} from "./protocol.ts";

export const sighted = (
  info: Session.Info,
  messages: readonly SessionMessage.Info[]
) => ({
  busy: info.time.busy,
  ended: hostIdleMessages(messages.slice(-1)).length > 0,
  idle: info.time.idle,
  last: messages.at(-1)?.id,
});

export const stands = (seen: Reread) =>
  (seen.orphaned || seen.read.ended) &&
  seen.again !== undefined &&
  seen.read.last === seen.again.last &&
  Equal.equals(seen.read.busy, seen.again.busy) &&
  Equal.equals(seen.read.idle, seen.again.idle);

export const queuedAs = (run: Dispatch, inbox: MessageId) =>
  run.followUp?.inbox === inbox && !run.followUp.delivered;

export const delivered = (run: Dispatch) => run.followUp?.delivered === true;

export const endsRun = (
  run: Dispatch,
  session: SessionId,
  evidence: EndEvidence
) =>
  run.session === session &&
  (run.followUp
    ? isExecutionEnd(evidence) && delivered(run)
    : DateTime.toEpochMillis(run.startedAt) <=
      DateTime.toEpochMillis(evidence.endedAt));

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
          DateTime.toEpochMillis(hostMessageCreatedAt(message)) >=
            DateTime.toEpochMillis(run.startedAt))
  );

  const found = messages[input];

  if (!found) {
    return;
  }

  const [firstEnding] = hostIdleMessages(messages.slice(input + 1));

  return {
    ended:
      firstEnding &&
      RunEndSchema.make({
        endedAt: firstEnding.time.created,
        status: isHostOutcomeSucceeded(firstEnding.outcome)
          ? "completed"
          : "failed",
      }),
    inbox: found.id,
  };
};

export const matchesClaim = (
  run: Dispatch,
  event: typeof SettlementEventSchemas.claim.Type
) =>
  !run.session && run.agent === event.agent && launchTitle(run) === event.title;

export const matchesEnqueue = (
  run: Dispatch,
  event: typeof SettlementEventSchemas.enqueue.Type
) =>
  run.session === event.session &&
  run.followUp !== undefined &&
  run.followUp.inbox === undefined &&
  followUpPrompt(run) === event.text;

export const endedRun = (
  run: Dispatch,
  status: TerminalStatus,
  endedAt: DateTime.Utc
) => new Dispatch({ ...run, endedAt, status });

export const returnedRun = (
  run: Dispatch,
  event: typeof SettlementEventSchemas.return.Type
) => {
  const linked = event.session ?? run.session;
  const sameSession = linked === run.session;
  const settled = sameSession && isTerminal(run);

  const status =
    isFailedStatus(event.outcome) || !settled ? event.outcome : run.status;

  if (sameSession && run.status === status) {
    return;
  }

  return new Dispatch({
    ...run,
    endedAt: isRunningStatus(status)
      ? undefined
      : ((sameSession ? run.endedAt : undefined) ?? event.endedAt),
    session: linked,
    status,
  });
};
