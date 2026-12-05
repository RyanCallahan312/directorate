import { DateTime, Schema } from "effect";

import {
  CallIdSchema,
  MessageIdSchema,
  SessionIdSchema,
} from "../../platform/host-id.ts";
import type { SessionId } from "../../platform/host-id.ts";
import {
  Dispatch,
  ReturnStatusSchema,
  TerminalStatusSchema,
} from "./lifecycle.ts";

const RunEndSchema = Schema.Struct({
  endedAt: Schema.DateTimeUtc,
  status: TerminalStatusSchema,
});

const EndEvidenceSchema = Schema.TaggedUnion({
  Execution: RunEndSchema.fields,
  Idle: RunEndSchema.fields,
});

export const EndEvidenceCases = EndEvidenceSchema.cases;

export type EndEvidence = typeof EndEvidenceSchema.Type;

const isExecutionEnd = EndEvidenceSchema.isAnyOf(["Execution"]);

export const endsRun = (
  run: Dispatch,
  session: SessionId,
  evidence: EndEvidence
) =>
  run.session === session &&
  (run.followUp
    ? isExecutionEnd(evidence) && run.followUp.delivered === true
    : DateTime.toEpochMillis(run.startedAt) <=
      DateTime.toEpochMillis(evidence.endedAt));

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
