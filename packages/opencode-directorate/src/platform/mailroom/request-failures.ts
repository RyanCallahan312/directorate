import { Option, Schema } from "effect";

import { ClaimFamilySchema, familyOf } from "../claims.ts";
import { RequestIdSchema } from "../reply-channel.ts";

/** How a caller finds out what a command it gave up on did, by the family of its key. */
const READ_AGAIN = Schema.Record(ClaimFamilySchema, Schema.String).make({
  binding:
    "the session may hold a new review now: check with directorate_wait before starting another",
  review:
    "read the review again (directorate_wait or directorate_ledger_list) before retrying",
  ship: "run /directorate-ship status before retrying",
});

/**
 * No answer within the channel's deadline. The command was asked to stop before its commit, but one already committing
 * finishes: it may still complete.
 */
export class AskTimedOut extends Schema.TaggedError<
  AskTimedOut,
  { readonly brand: unique symbol }
>()("AskTimedOut", { key: Schema.String, requestId: RequestIdSchema }) {
  override get message() {
    const family = familyOf(this.key);

    return `${this.key} did not answer in time. The command was asked to stop, but it may still complete: ${Option.match(
      family,
      {
        onNone: () => "read its state again before retrying",
        onSome: (named) => READ_AGAIN[named],
      }
    )}.`;
  }
}

/** The actor ignored the command in a state that could take one, or stayed busy each time it was offered. */
export class NotAdmitted extends Schema.TaggedError<
  NotAdmitted,
  { readonly brand: unique symbol }
>()("NotAdmitted", { key: Schema.String, requestId: RequestIdSchema }) {
  override get message() {
    return `${this.key} could not take this command now. Try again.`;
  }
}

/** The actor stopped after admitting the command and before answering: whether its work committed is on disk. */
export class WriterStopped extends Schema.TaggedError<
  WriterStopped,
  { readonly brand: unique symbol }
>()("WriterStopped", { key: Schema.String }) {
  override get message() {
    return `${this.key} stopped before answering. Read its state again before retrying.`;
  }
}

/** The activation is closing, or stands down: it takes no new commands. */
export class MailroomClosed extends Schema.TaggedError<
  MailroomClosed,
  { readonly brand: unique symbol }
>()("MailroomClosed", { key: Schema.String }) {
  override get message() {
    return `The Directorate is reloading; ${this.key} takes no commands until it is back. Try again.`;
  }
}

/** Another activation kept the claim through every handover. */
export class ClaimContested extends Schema.TaggedError<
  ClaimContested,
  { readonly brand: unique symbol }
>()("ClaimContested", { holder: Schema.String, key: Schema.String }) {
  override get message() {
    return `${this.key} is held by another Directorate instance (${this.holder}) that did not hand it over. Try again.`;
  }
}

/** What the Mailroom itself may fail an `ask`, `tell`, or `observe` with, besides hydrating and the answer's own error. */
export type MailroomError =
  | AskTimedOut
  | NotAdmitted
  | WriterStopped
  | MailroomClosed
  | ClaimContested;
