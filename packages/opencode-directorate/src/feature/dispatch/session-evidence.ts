import { DateTime, Match, Schema } from "effect";

import { MessageIdSchema, SessionIdSchema } from "../../platform/host-id.ts";
import {
  isShutdown,
  isUserInput,
  isUserStop,
} from "../../platform/platform.ts";
import type { SessionEvent } from "./events.ts";
import { mayBeFollowUp, TerminalStatusSchema } from "./lifecycle.ts";

const InboxSchema = { inbox: MessageIdSchema };
const EndSchema = { at: Schema.DateTimeUtc };

export const SessionEvidenceSchema = Schema.TaggedUnion({
  Cancelled: { ...InboxSchema, ...EndSchema },
  ChildCreated: {
    agent: Schema.String,
    parent: SessionIdSchema,
    title: Schema.optional(Schema.String),
  },
  Deleted: {},
  Delivered: { ...InboxSchema, ...EndSchema },
  Enqueued: { ...InboxSchema, text: Schema.String },
  ExecutionEnded: { ...EndSchema, status: TerminalStatusSchema },
  Idle: EndSchema,
  Ignored: {},
  UserStopped: EndSchema,
});

const evidence = SessionEvidenceSchema.cases;

export const sessionEvidence = Match.type<SessionEvent>().pipe(
  Match.discriminatorsExhaustive("type")({
    "session.created": ({ data }) =>
      data.parentID
        ? evidence.ChildCreated.make({
            agent: String(data.agent ?? ""),
            parent: data.parentID,
            title: data.title,
          })
        : evidence.Ignored.make({}),
    "session.deleted": () => evidence.Deleted.make({}),
    "session.execution.failed": ({ created }) =>
      evidence.ExecutionEnded.make({
        at: DateTime.makeUnsafe(created),
        status: "failed",
      }),
    "session.execution.interrupted": ({ created, data }) => {
      if (isShutdown(data.reason)) {
        return evidence.Ignored.make({});
      }

      return isUserStop(data.reason)
        ? evidence.UserStopped.make({ at: DateTime.makeUnsafe(created) })
        : evidence.ExecutionEnded.make({
            at: DateTime.makeUnsafe(created),
            status: "failed",
          });
    },
    "session.execution.succeeded": ({ created }) =>
      evidence.ExecutionEnded.make({
        at: DateTime.makeUnsafe(created),
        status: "completed",
      }),
    "session.idle": ({ created }) =>
      evidence.Idle.make({ at: DateTime.makeUnsafe(created) }),
    "session.inbox.cancelled": ({ created, data }) =>
      evidence.Cancelled.make({
        at: DateTime.makeUnsafe(created),
        inbox: data.inboxID,
      }),
    "session.inbox.delivered": ({ created, data }) =>
      evidence.Delivered.make({
        at: DateTime.makeUnsafe(created),
        inbox: data.inboxID,
      }),
    "session.inbox.enqueued": ({ data: { inboxID, item } }) =>
      isUserInput(item) && mayBeFollowUp(item.payload.text)
        ? evidence.Enqueued.make({ inbox: inboxID, text: item.payload.text })
        : evidence.Ignored.make({}),
    "session.moved": () => evidence.Ignored.make({}),
  })
);
