import { DateTime, Match, Schema } from "effect";

import {
  isShutdown,
  isUserInput,
  isUserStop,
} from "../../platform/platform.ts";
import type { SessionEvent } from "./events.ts";
import { mayBeFollowUp } from "./lifecycle.ts";

const SessionEvidenceSchema = Schema.TaggedUnion({
  Cancelled: {},
  ChildCreated: {},
  Deleted: {},
  Delivered: {},
  Enqueued: {},
  ExecutionEnded: {},
  Idle: {},
  Ignored: {},
  UserStopped: {},
});

const evidence = SessionEvidenceSchema.cases;

const executionEnded = (created: number, status: "completed" | "failed") => ({
  ...evidence.ExecutionEnded.make({}),
  at: DateTime.makeUnsafe(created),
  status,
});

export const sessionEvidence = Match.type<SessionEvent>().pipe(
  Match.discriminatorsExhaustive("type")({
    "session.created": ({ data }) =>
      data.parentID
        ? {
            ...evidence.ChildCreated.make({}),
            agent: String(data.agent ?? ""),
            parent: data.parentID,
            title: data.title,
          }
        : evidence.Ignored.make({}),
    "session.deleted": () => evidence.Deleted.make({}),
    "session.execution.failed": ({ created }) =>
      executionEnded(created, "failed"),
    "session.execution.interrupted": ({ created, data }) => {
      if (isShutdown(data.reason)) {
        return evidence.Ignored.make({});
      }

      return isUserStop(data.reason)
        ? { ...evidence.UserStopped.make({}), at: DateTime.makeUnsafe(created) }
        : executionEnded(created, "failed");
    },
    "session.execution.succeeded": ({ created }) =>
      executionEnded(created, "completed"),
    "session.idle": ({ created }) => ({
      ...evidence.Idle.make({}),
      at: DateTime.makeUnsafe(created),
    }),
    "session.inbox.cancelled": ({ created, data }) => ({
      ...evidence.Cancelled.make({}),
      at: DateTime.makeUnsafe(created),
      inbox: data.inboxID,
    }),
    "session.inbox.delivered": ({ created, data }) => ({
      ...evidence.Delivered.make({}),
      at: DateTime.makeUnsafe(created),
      inbox: data.inboxID,
    }),
    "session.inbox.enqueued": ({ data: { inboxID, item } }) =>
      isUserInput(item) && mayBeFollowUp(item.payload.text)
        ? {
            ...evidence.Enqueued.make({}),
            inbox: inboxID,
            text: item.payload.text,
          }
        : evidence.Ignored.make({}),
    "session.moved": () => evidence.Ignored.make({}),
  })
);
