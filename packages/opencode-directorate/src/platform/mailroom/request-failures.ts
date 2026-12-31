import { Option, Schema } from "effect";

import { ActivationIdSchema } from "#platform/activation-id.ts";
import {
  ClaimFamilySchema,
  ClaimKeySchema,
  familyOf,
} from "#platform/claims/claim-key.ts";
import { RequestIdSchema } from "#platform/mailroom/reply-channel.ts";

const READ_AGAIN = Schema.Record(ClaimFamilySchema, Schema.String).make({
  binding:
    "the session may hold a new review now: check with directorate_wait before starting another",
  review:
    "read the review again (directorate_wait or directorate_ledger_list) before retrying",
});

export class AskTimedOut extends Schema.TaggedError<
  AskTimedOut,
  { readonly brand: unique symbol }
>()("AskTimedOut", { key: ClaimKeySchema, requestId: RequestIdSchema }) {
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

export class NotAdmitted extends Schema.TaggedError<
  NotAdmitted,
  { readonly brand: unique symbol }
>()("NotAdmitted", { key: ClaimKeySchema, requestId: RequestIdSchema }) {
  override get message() {
    return `${this.key} could not take this command now. Try again.`;
  }
}

export class WriterStopped extends Schema.TaggedError<
  WriterStopped,
  { readonly brand: unique symbol }
>()("WriterStopped", { key: ClaimKeySchema }) {
  override get message() {
    return `${this.key} stopped before answering. Read its state again before retrying.`;
  }
}

export class MailroomClosed extends Schema.TaggedError<
  MailroomClosed,
  { readonly brand: unique symbol }
>()("MailroomClosed", { key: Schema.optionalKey(ClaimKeySchema) }) {
  override get message() {
    return `The Directorate is reloading; ${this.key ?? "the Directorate"} takes no commands until it is back. Try again.`;
  }
}

export class ClaimContested extends Schema.TaggedError<
  ClaimContested,
  { readonly brand: unique symbol }
>()("ClaimContested", {
  detail: Schema.optionalKey(Schema.String),
  holder: Schema.optionalKey(ActivationIdSchema),
  key: ClaimKeySchema,
}) {
  override get message() {
    if (this.detail !== undefined) {
      return `Cannot claim ${this.key}: ${this.detail}`;
    }

    const holder = this.holder === undefined ? "" : ` (${this.holder})`;

    return `${this.key} is already held by a Directorate writer${holder}. Try again after it stops.`;
  }
}

type ClaimFailure = AskTimedOut | NotAdmitted | WriterStopped | ClaimContested;

export type MailroomError = MailroomClosed | ClaimFailure;
