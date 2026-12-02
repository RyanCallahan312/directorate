import type { SessionInbox } from "@opencode/schema/session-inbox";
import type { SessionMessage } from "@opencode/schema/session-message";
import {
  DateTime,
  Duration,
  Function,
  Predicate,
  Result,
  Schema,
  Struct,
} from "effect";

import { SessionIdSchema } from "../../platform/host-id.ts";
import type { MessageId, SessionId } from "../../platform/host-id.ts";
import {
  HostActivitySchema,
  hostIdleMessages,
  hostMessageCreatedAt,
  isHostOutcomeFailed,
  isHostOutcomeSucceeded,
  isSynthetic,
  isUserInput,
} from "../../platform/platform.ts";
import type { HostSessionActivity } from "../../platform/platform.ts";
import type { EpochMillis } from "../../platform/stored.ts";
import { ShipIdSchema } from "../review/ship-link.ts";
import type { ShipId } from "../review/ship-link.ts";
import { isUserKind } from "./handoff.ts";
import type { Plan, ShipState } from "./state.ts";

const COMPLETION_NOTICE_GRACE = Duration.seconds(30);

const ShipInputStampSchema = Schema.Struct({
  shipID: ShipIdSchema,
  source: Schema.Literal("directorate-ship"),
});

const hasShipSource = Schema.is(
  ShipInputStampSchema.mapFields(Struct.pick(["source"]))
);

export const shipMark = (id: ShipId) =>
  ShipInputStampSchema.make({ shipID: id, source: "directorate-ship" });

const hasCompletionNoticeStamp = Schema.is(
  Schema.Struct({
    childID: SessionIdSchema,
    source: Schema.Literal("subagent"),
  })
);

export const isSubagentWork = Schema.is(
  Schema.Struct({ kind: Schema.Literal("subagent") })
);

export const isUserTurn = Schema.is(
  Schema.Struct({ role: Schema.Literal("user") })
);

const userKind = (metadata: SessionMessage.Info["metadata"]) =>
  hasShipSource(metadata) ? "other" : "user";

const syntheticKind = (metadata: SessionMessage.Info["metadata"]) =>
  hasCompletionNoticeStamp(metadata) ? { child: metadata.childID } : "other";

export const inboxKind = (item: SessionInbox.Item) => {
  if (isUserInput(item)) {
    return userKind(item.payload.metadata);
  }

  return isSynthetic(item) ? syntheticKind(item.payload.metadata) : "other";
};

export const messageKind = (message: SessionMessage.Info) => {
  if (isUserInput(message)) {
    return userKind(message.metadata);
  }

  return isSynthetic(message) ? syntheticKind(message.metadata) : "other";
};

export const handoff =
  "An ordinary user prompt was delivered. Ship yielded control; use /directorate-ship resume when ready.";

export const noProvenance =
  "Could not verify the continuation's originating Ship input. Use /directorate-ship resume when ready.";

export const compacted =
  "OpenCode installed a checkpoint that hides the continuation's context. Ship paused without sending further instructions. Use /directorate-ship resume to reassess from the saved Directive.";

const isCompletedCompaction = Schema.is(
  Schema.Struct({
    status: Schema.Literal("completed"),
    type: Schema.Literal("compaction"),
  })
);

export const checkpointID = (messages: readonly SessionMessage.Info[]) =>
  messages.findLast(isCompletedCompaction)?.id;

export const superseded = (
  messages: readonly SessionMessage.Info[],
  ship: ShipId,
  origin?: MessageId,
  markerID?: MessageId
) => {
  const start = messages.findIndex(
    (message) =>
      message.id === origin &&
      hasShipSource(message.metadata) &&
      message.metadata.shipID === ship
  );

  if (start === -1) {
    return noProvenance;
  }

  const newer = messages.slice(start + 1);

  if (newer.some((message) => isUserKind(messageKind(message)))) {
    return handoff;
  }

  return markerID &&
    !newer.some((message) => message.id === markerID && isSynthetic(message))
    ? noProvenance
    : undefined;
};

export const admissionIn = (
  messages: readonly SessionMessage.Info[],
  ship: ShipState
) => ({
  seen: messages.some((message) => message.id === ship.inbox?.id),
  superseded: ship.plan && superseded(messages, ship.id, ship.plan.origin),
});

export const checkpointHidesPlan = (
  messages: readonly SessionMessage.Info[],
  plan: Plan
) => {
  const checkpoint = checkpointID(messages);

  return (
    checkpoint !== undefined &&
    checkpoint !== plan.checkpoint &&
    (!messages.some((message) => message.id === plan.id) ||
      !messages.some((message) => message.id === plan.origin))
  );
};

export const HoldSchema = Schema.Literals([
  "busy",
  "interrupted",
  "missing",
  "unnoticed",
]);

export const isBusy = Schema.is(HoldSchema.pick(["busy"]));

export const BLOCKED = Schema.Record(
  HoldSchema.pick(["interrupted", "missing", "unnoticed"]),
  Schema.String
).make({
  interrupted: "The Liaison was interrupted before reporting.",
  missing:
    "The review's Liaison session is no longer available. Resuming dispatches a replacement, which may restart part of the review's time budget.",
  unnoticed:
    "A waiting subagent finished, but its completion message was not delivered.",
});

const turnFailure = (turn: SessionMessage.Idle) =>
  isHostOutcomeFailed(turn.outcome)
    ? `The session failed${turn.error ? `: ${turn.error.message}` : ""}.`
    : "The session was interrupted.";

export const proven = (
  state: ShipState,
  messages: readonly SessionMessage.Info[],
  failed?: string
) => {
  const { inbox, plan } = state;
  const id = inbox?.id ?? state.origin;

  const input = messages.find(
    (message) =>
      message.id === id && (isUserInput(message) || isSynthetic(message))
  );

  if (!input) {
    return inbox && inbox.deliveredAt === undefined
      ? undefined
      : Result.fail(checkpointID(messages) ? compacted : noProvenance);
  }

  const afterOwnInput = messages.slice(messages.indexOf(input) + 1);
  const ended = hostIdleMessages(afterOwnInput);

  if (!ended.length) {
    return;
  }

  const firstNonSuccess = ended.find(
    ({ outcome }) => !isHostOutcomeSucceeded(outcome)
  );

  const reason =
    plan && checkpointHidesPlan(messages, plan)
      ? compacted
      : superseded(messages, state.id, plan?.origin ?? input.id, plan?.id);

  return Result.succeed({
    after: afterOwnInput,
    origin: input.id,
    reason:
      reason ?? (firstNonSuccess && (failed ?? turnFailure(firstNonSuccess))),
  });
};

export const held = (
  { activity }: HostSessionActivity,
  now: typeof EpochMillis.Type,
  unnoticed: boolean
) =>
  HostActivitySchema.match(activity, {
    HostIdle: ({ end }) => {
      if (!unnoticed) {
        return;
      }

      return now - DateTime.toEpochMillis(end) <=
        Duration.toMillis(COMPLETION_NOTICE_GRACE)
        ? HoldSchema.make("busy")
        : HoldSchema.make("unnoticed");
    },
    HostOrphaned: Function.constUndefined,
    HostRunning: () => HoldSchema.make("busy"),
  });

export const gone = (owner: boolean, unnoticed: boolean) => {
  if (owner) {
    return HoldSchema.make("missing");
  }

  return unnoticed ? HoldSchema.make("unnoticed") : undefined;
};

export const noticed = (
  message: SessionMessage.Info,
  awaiting: Readonly<Record<SessionId, typeof EpochMillis.Type>>
) => {
  const kind = messageKind(message);

  return Predicate.isObject(kind) &&
    DateTime.toEpochMillis(hostMessageCreatedAt(message)) >=
      (awaiting[kind.child] ?? Infinity)
    ? kind.child
    : undefined;
};
