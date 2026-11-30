import { Data, DateTime, Match, Schema } from "effect";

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

const evidence = Data.taggedEnum<typeof SessionEvidenceSchema.Type>();

export const sessionEvidence = Match.type<SessionEvent>().pipe(
  Match.discriminatorsExhaustive("type")({
    "session.created": ({ data }) =>
      data.parentID
        ? evidence.ChildCreated({
            agent: String(data.agent ?? ""),
            parent: data.parentID,
            title: data.title,
          })
        : evidence.Ignored(),
    "session.deleted": () => evidence.Deleted(),
    "session.execution.failed": ({ created }) =>
      evidence.ExecutionEnded({
        at: DateTime.makeUnsafe(created),
        status: "failed",
      }),
    "session.execution.interrupted": ({ created, data }) => {
      if (isShutdown(data.reason)) {
        return evidence.Ignored();
      }

      return isUserStop(data.reason)
        ? evidence.UserStopped({ at: DateTime.makeUnsafe(created) })
        : evidence.ExecutionEnded({
            at: DateTime.makeUnsafe(created),
            status: "failed",
          });
    },
    "session.execution.succeeded": ({ created }) =>
      evidence.ExecutionEnded({
        at: DateTime.makeUnsafe(created),
        status: "completed",
      }),
    "session.idle": ({ created }) =>
      evidence.Idle({ at: DateTime.makeUnsafe(created) }),
    "session.inbox.cancelled": ({ created, data }) =>
      evidence.Cancelled({
        at: DateTime.makeUnsafe(created),
        inbox: data.inboxID,
      }),
    "session.inbox.delivered": ({ created, data }) =>
      evidence.Delivered({
        at: DateTime.makeUnsafe(created),
        inbox: data.inboxID,
      }),
    "session.inbox.enqueued": ({ data: { inboxID, item } }) =>
      isUserInput(item) && mayBeFollowUp(item.payload.text)
        ? evidence.Enqueued({ inbox: inboxID, text: item.payload.text })
        : evidence.Ignored(),
    "session.moved": () => evidence.Ignored(),
  })
);
