import { Schema } from "effect";

import {
  CallIdSchema,
  MessageIdSchema,
  SessionIdSchema,
} from "../../platform/host-id.ts";
import {
  Dispatch,
  ReturnStatusSchema,
  TerminalStatusSchema,
} from "./lifecycle.ts";

/**
 * What says a session's execution ended: a session.idle event; an execution event, which also settles delivered
 * follow-ups and may fail a completed run; or the host's own record, read after a reload, which settles only the
 * outstanding runs that were no follow-up.
 */
export const EndMarkerSchema = Schema.Literals(["idle", "execution", "record"]);

export type EndMarker = typeof EndMarkerSchema.Type;

/** How a run ended: its final state, as seal.json names it, and when. */
export const RunEndSchema = Schema.Struct({
  endedAt: Schema.DateTimeUtc,
  status: TerminalStatusSchema,
});

export const RunSchema = Schema.Struct({ run: Dispatch });

// ---------- Recovery reads: what the host showed, and whether it still shows it ----------

/**
 * What one read of the host showed of a session: when its latest execution began and when its latest one ended, in
 * milliseconds that several executions can share; the id of its history's last message, which no other message has;
 * and whether that message marks a turn's end.
 */
const SightingSchema = Schema.Struct({
  busy: Schema.optional(Schema.DateTimeUtc),
  ended: Schema.Boolean,
  idle: Schema.optional(Schema.DateTimeUtc),
  last: Schema.optional(MessageIdSchema),
});

/**
 * A recovery read: the session's record and history, read before the door, and both read again inside it (none if
 * the host no longer has the session). `orphaned`: the sweep found it left mid-turn by a restart, with no end to show.
 */
export const RereadSchema = Schema.Struct({
  again: Schema.optional(SightingSchema),
  orphaned: Schema.Boolean,
  read: SightingSchema,
});

export type Reread = typeof RereadSchema.Type;

export const ReturnEventSchema = Schema.Struct({
  call: CallIdSchema,
  endedAt: Schema.DateTimeUtc,
  /** The subagent call errored: a launch it rejected before it ran is withdrawn. */
  errored: Schema.Boolean,
  outcome: ReturnStatusSchema,
  session: Schema.optional(SessionIdSchema),
});
