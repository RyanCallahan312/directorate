import { Duration, Schema } from "effect";

import { MessageIdSchema, SessionIdSchema } from "../../platform/host-id.ts";
import { RequestIdSchema } from "../../platform/reply-channel.ts";
import { EpochMillis } from "../../platform/stored.ts";
import { EntrySchema, InboxKindSchema, SettledSchema } from "./handoff.ts";
import {
  AdvanceMode,
  JobSchema,
  RefusalSchema,
  StartMode,
  TriggerFields,
} from "./logic.ts";
import { RunSchema } from "./run.ts";
import { PlanSchema, ShipState } from "./state.ts";
import { WriteNumberSchema } from "./write-number.ts";

export { WriteNumberSchema } from "./write-number.ts";

export const Ship = Schema.toType(ShipState);
export const MessageID = Schema.toType(MessageIdSchema);
export const SessionID = Schema.toType(SessionIdSchema);

/** How often a running ship reconciles unasked, for the callbacks it may have missed. */
export const WATCH_INTERVAL = Duration.seconds(30);

/** One model request the `context` region answers: its request id, and its messages as the render reads them. */
export const RenderRequestSchema = Schema.Struct({
  entries: Schema.Array(EntrySchema),
  requestId: RequestIdSchema,
});

export const Requested = { requestId: RequestIdSchema };

const AtFields = {
  at: EpochMillis,
  failed: Schema.optional(Schema.String),
};

export const ContextSchema = Schema.Struct({
  accepted: Schema.optional(RequestIdSchema),
  /**
   * An attach is left undecided (a stop cut it short, or its review did not answer and its record names no ship yet):
   * the `watch` keeps reconciling, so its repair asks the review again, until the review's answer decides it.
   */
  attachPending: Schema.Boolean,
  /** The last request a caller cancelled: its job still finishes (a commit is never abandoned), and nobody hears it. */
  cancelled: Schema.optional(RequestIdSchema),
  /**
   * What is due once `progress` rests: `reconcile`, a reconciliation from the host's record, set by the `watch` timer, by
   * the Station's gap (in any state, coalesced while a job runs), and on restore for a running ship a prior boot drove.
   */
  due: Schema.Struct({ reconcile: Schema.Boolean }),
  /** The command's session runs a Directorate agent, which may not drive a ship. */
  fromAgent: Schema.Boolean,
  /**
   * The jobs commands and host events asked for, oldest first, each admitted the moment it arrives, in any state, and
   * taken up in order once `progress` rests: nothing a busy ship hears is lost or left to its sender to retry. A
   * session's deletion goes first, and a job still reading gives way to it.
   */
  inbox: Schema.Array(JobSchema),
  job: Schema.optional(JobSchema),
  /** What each queued input is, by inbox ID, until it settles. A rehydrated actor forgets them. */
  kinds: Schema.Record(MessageID, InboxKindSchema),
  /** When the job's ship was read. */
  now: EpochMillis,
  /** This location's ship: events act on it. */
  owned: Schema.Boolean,
  /** Model requests waiting for the `context` region. */
  renders: Schema.Array(RenderRequestSchema),
  /**
   * The jobs renders left `progress`, oldest first: what a render found its plan needs besides the render, written once
   * `progress` rests, which then answers the render. The `context` region writes nothing but a plan's render, so no
   * job's write ever overwrites, or is overwritten by, one of its own.
   */
  rulings: Schema.Array(JobSchema),
  run: RunSchema,
  /** `progress` is submitting: a render may only record the plan's render, never change the ship otherwise. */
  sending: Schema.Boolean,
  sessionID: SessionID,
  /** The ship as last stored, wherever it runs. */
  ship: Schema.optional(Ship),
  /** The number of the last write adopted: an older one never replaces it. */
  version: WriteNumberSchema,
  /**
   * The ship is being stopped (a handover, an eviction, a drain): the job in hand finishes, then the ship stops at rest
   * without taking up another; what its inbox still holds is handed to its next writer (`handover`).
   */
  yielding: Schema.Boolean,
});

export type Context = typeof ContextSchema.Type;

export const JobInputSchema = Schema.Struct({
  job: JobSchema,
  sessionID: SessionID,
});

export const LoadOutputSchema = Schema.Option(
  Schema.Struct({
    attaching: Schema.UndefinedOr(TriggerFields.sealed.seal),
    now: ContextSchema.fields.now,
    owned: Schema.Boolean,
    session: Schema.UndefinedOr(
      Schema.Struct({ elsewhere: Schema.Boolean, fromAgent: Schema.Boolean })
    ),
    ship: Schema.UndefinedOr(Ship),
  })
);

/**
 * What a stopping ship hands its next writer in the process: the host events and hooks its inbox admitted and never took
 * up, oldest first, and what each queued input is. Commands and new seals are not handed over: their callers hear the
 * writer stopped, and ask again.
 */
export const HandoverSchema = Schema.Struct({
  inbox: Schema.Array(JobSchema),
  kinds: Schema.Record(MessageID, InboxKindSchema),
});

export type Handover = typeof HandoverSchema.Type;

/** A write an effect made: the ship, whether events act on it, and its number. */
const CommittedSchema = Schema.Struct({
  owned: Schema.Boolean,
  ship: Ship,
  version: WriteNumberSchema,
});

export type Committed = typeof CommittedSchema.Type;

/** The state inputs of `progress`'s working states: what each one works on. */
export const Inputs = {
  attaching: Schema.Struct({ seal: TriggerFields.sealed.seal, write: Ship }),
  attributing: Schema.Struct({
    ...AtFields,
    fallback: Schema.optional(Ship),
    ship: Ship,
    terminal: Schema.Boolean,
    write: Schema.optional(Ship),
  }),
  blocking: Schema.Struct({ known: Ship, origin: MessageID, ship: Ship }),
  checkpointing: Schema.Struct({
    at: EpochMillis,
    id: MessageID,
    plan: Schema.toType(PlanSchema),
    ship: Ship,
  }),
  classifying: Schema.Struct({ ...SettledSchema.fields, ship: Ship }),
  committing: Schema.Struct({
    status: Schema.optional(Schema.String),
    write: Ship,
  }),
  confirming: Schema.Struct({ ...AtFields, ship: Ship }),
  deciding: Schema.Struct({
    base: Schema.optional(Ship),
    mode: Schema.Union([AdvanceMode, StartMode]),
  }),
  inquiring: Schema.Struct({ at: EpochMillis, id: MessageID, ship: Ship }),
  linking: Schema.Struct({
    failure: Schema.optional(Schema.String),
    write: Schema.optional(Ship),
  }),
  proving: Schema.Struct({
    failed: Schema.optional(Schema.String),
    ship: Ship,
    write: Schema.optional(Ship),
  }),
  reconciling: Schema.Struct({ ...AtFields, ship: Ship }),
  refusing: Schema.Struct({ refusal: RefusalSchema }),
  repairing: Schema.Struct({
    seal: TriggerFields.sealed.seal,
    why: Schema.optional(Schema.String),
  }),
  submitting: Schema.Struct({
    id: MessageID,
    intent: Ship,
    manual: Schema.Boolean,
    submitted: Ship,
    text: Schema.String,
  }),
};

export const CommandReadingSchema = Schema.TaggedUnion({
  Act: TriggerFields.command,
  Inquire: Inputs.inquiring.fields,
  Refuse: Inputs.refusing.fields,
});

export const isCommandReading = Schema.is(CommandReadingSchema);

const Leaf = {};

export const ShipStates = {
  gone: Leaf,
  live: {
    states: {
      context: {
        states: {
          checking: { schemas: { input: RenderRequestSchema } },
          committingRender: {
            schemas: {
              input: Schema.Struct({
                ...Requested,
                base: Ship,
                render: Schema.Boolean,
                text: Schema.optional(Schema.String),
              }),
            },
          },
          idle: Leaf,
          replanning: {
            schemas: {
              input: Schema.Struct({
                ...Requested,
                base: Ship,
                userTurn: Schema.Boolean,
              }),
            },
          },
        },
      },
      progress: {
        states: {
          abandoning: { id: "ship.live.progress.abandoning", schemas: {} },
          aborting: { id: "ship.live.progress.aborting", schemas: {} },
          answering: { id: "ship.live.progress.answering", schemas: {} },
          committing: {
            id: "ship.live.progress.committing",
            schemas: { input: Inputs.committing },
          },
          dropping: { id: "ship.live.progress.dropping", schemas: {} },
          linking: {
            id: "ship.live.progress.linking",
            schemas: { input: Inputs.linking },
          },
          preemptible: {
            states: {
              attaching: {
                id: "ship.live.progress.attaching",
                schemas: { input: Inputs.attaching },
              },
              attributing: {
                id: "ship.live.progress.attributing",
                schemas: { input: Inputs.attributing },
              },
              blocking: {
                id: "ship.live.progress.blocking",
                schemas: { input: Inputs.blocking },
              },
              checkpointing: {
                id: "ship.live.progress.checkpointing",
                schemas: { input: Inputs.checkpointing },
              },
              classifying: {
                id: "ship.live.progress.classifying",
                schemas: { input: Inputs.classifying },
              },
              confirming: {
                id: "ship.live.progress.confirming",
                schemas: { input: Inputs.confirming },
              },
              deciding: {
                id: "ship.live.progress.deciding",
                schemas: { input: Inputs.deciding },
              },
              inquiring: {
                id: "ship.live.progress.inquiring",
                schemas: { input: Inputs.inquiring },
              },
              loading: { id: "ship.live.progress.loading", schemas: {} },
              proving: {
                id: "ship.live.progress.proving",
                schemas: { input: Inputs.proving },
              },
              reconciling: {
                id: "ship.live.progress.reconciling",
                schemas: { input: Inputs.reconciling },
              },
              repairing: {
                id: "ship.live.progress.repairing",
                schemas: { input: Inputs.repairing },
              },
            },
          },
          refusing: {
            id: "ship.live.progress.refusing",
            schemas: { input: Inputs.refusing },
          },
          resting: {
            states: {
              absent: Leaf,
              complete: Leaf,
              driving: {
                states: {
                  active: {
                    states: {
                      executing: Leaf,
                      parkedForChildren: Leaf,
                      wokenByNotice: Leaf,
                    },
                  },
                  waiting: Leaf,
                },
              },
              paused: { states: { clear: Leaf, pending: Leaf } },
            },
          },
          restore: { id: "ship.live.progress.restore", schemas: {} },
          submitting: {
            id: "ship.live.progress.submitting",
            schemas: { input: Inputs.submitting },
          },
        },
      },
      watch: { states: { armed: Leaf } },
    },
  },
  yielded: Leaf,
} as const;
