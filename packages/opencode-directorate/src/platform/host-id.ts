import { Schema } from "effect";

export const SessionIdSchema = Schema.String.check(
  Schema.isStartingWith("ses")
).pipe(Schema.brand("SessionID"));

export type SessionId = typeof SessionIdSchema.Type;

export const asSessionId = Schema.decodeUnknownOption(SessionIdSchema);

export const MessageIdSchema = Schema.String.check(
  Schema.isStartingWith("msg_")
).pipe(Schema.brand("Session.Message.ID"));

export type MessageId = typeof MessageIdSchema.Type;

export const CallIdSchema = Schema.String.pipe(Schema.brand("Tool.CallID"));

export type CallId = typeof CallIdSchema.Type;
