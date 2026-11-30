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

const SightingSchema = Schema.Struct({
  busy: Schema.optional(Schema.DateTimeUtc),
  ended: Schema.Boolean,
  idle: Schema.optional(Schema.DateTimeUtc),
  last: Schema.optional(MessageIdSchema),
});

const RereadSchema = Schema.Struct({
  again: Schema.optional(SightingSchema),
  orphaned: Schema.Boolean,
  read: SightingSchema,
});

export type Reread = typeof RereadSchema.Type;

export const RunEndSchema = Schema.Struct({
  endedAt: Schema.DateTimeUtc,
  status: TerminalStatusSchema,
});

const endFields = {
  ...RunEndSchema.fields,
  seen: Schema.optional(RereadSchema),
};

const EndEvidenceSchema = Schema.TaggedUnion({
  Execution: endFields,
  Idle: endFields,
  LegacyRecord: RunEndSchema.fields,
  Record: { ...RunEndSchema.fields, seen: RereadSchema },
});

export const EndEvidenceCases = EndEvidenceSchema.cases;

export type EndEvidence = typeof EndEvidenceSchema.Type;

export const isExecutionEnd = EndEvidenceSchema.isAnyOf(["Execution"]);

export const isRecordEnd = EndEvidenceSchema.isAnyOf([
  "LegacyRecord",
  "Record",
]);

const InboxSchema = Schema.Struct({
  inbox: MessageIdSchema,
  session: SessionIdSchema,
});

export const SettlementEventSchemas = {
  cancel: InboxSchema.mapFields((fields) => ({
    ...fields,
    at: Schema.DateTimeUtc,
  })),
  claim: Schema.Struct({
    agent: Schema.String,
    linked: Schema.Boolean,
    session: SessionIdSchema,
    title: Schema.optional(Schema.String),
  }),
  deliver: InboxSchema,
  end: Schema.Struct({
    evidence: EndEvidenceSchema,
    latest: Schema.Boolean,
    session: SessionIdSchema,
  }),
  enqueue: InboxSchema.mapFields((fields) => ({
    ...fields,
    text: Schema.String,
  })),
  recover: InboxSchema.mapFields((fields) => ({
    ...fields,
    ended: Schema.optional(RunEndSchema),
    seen: RereadSchema,
  })),
  resume: Schema.Struct({
    latest: Schema.Boolean,
    session: SessionIdSchema,
  }),
  return: Schema.Struct({
    call: CallIdSchema,
    endedAt: Schema.DateTimeUtc,
    errored: Schema.Boolean,
    outcome: ReturnStatusSchema,
    session: Schema.optional(SessionIdSchema),
  }),
};

export const SettlementRunSchema = Schema.Struct({
  run: Schema.toType(Dispatch),
});

export const SettlementStates = {
  completed: { id: "dispatch-completed", schemas: {} },
  failed: { id: "dispatch-failed", schemas: {} },
  outstanding: {
    states: {
      launching: { id: "dispatch-launching", schemas: {} },
      running: { id: "dispatch-running", schemas: {} },
    },
  },
  restoring: {},
  withdrawn: { id: "dispatch-withdrawn", schemas: {} },
} as const;
