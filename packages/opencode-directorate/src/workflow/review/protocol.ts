import type { Effect } from "effect";
import { Schema } from "effect";

import { CallIdSchema, SessionIdSchema } from "../../platform/host-id.ts";
import { RequestIdSchema } from "../../platform/platform.ts";
import { EpochMillis } from "../../platform/stored.ts";
import { StoreVersion } from "../../records/records.ts";
import { ProseSchema, ToolCall } from "../../seal/door.ts";
import { Seal } from "../../seal/record.ts";
import { SealIdSchema } from "../../seal/seal-id.ts";

export const TransactedSchema = Schema.Struct({
  at: EpochMillis,
  seal: Schema.UndefinedOr(Schema.toType(Seal)),
  version: Schema.UndefinedOr(Schema.toType(StoreVersion)),
});

export type Transacted = typeof TransactedSchema.Type;

export type DoorJob = Effect.Effect<Transacted>;

export const ReportRequestSchema = Schema.TaggedStruct("Report", {
  call: ToolCall,
  prose: ProseSchema,
  requestId: RequestIdSchema,
});

export const AbandonRequestSchema = Schema.TaggedStruct("Abandon", {
  abandonedBy: SessionIdSchema,
  requestId: RequestIdSchema,
});

export const FilingRequestSchema = Schema.Union([
  ReportRequestSchema,
  AbandonRequestSchema,
]).pipe(Schema.toTaggedUnion("_tag"));

export type FilingRequest = typeof FilingRequestSchema.Type;

export const LineAnswerSchema = Schema.Struct({
  line: Schema.UndefinedOr(Schema.String),
  requestIds: Schema.Array(RequestIdSchema),
  served: Schema.Boolean,
});

const CommittedSchema = Schema.Struct({
  seal: Schema.toType(Seal),
  version: Schema.UndefinedOr(Schema.toType(StoreVersion)),
});

export const SealInputSchema = Schema.Struct({
  id: SealIdSchema,
  seal: Schema.UndefinedOr(Schema.toType(Seal)),
});

export const IdInputSchema = Schema.Struct({ id: SealIdSchema });

export const RequestInputSchema = Schema.Struct({
  id: SealIdSchema,
  requestId: RequestIdSchema,
});

export const FilingInputSchema = Schema.Struct({
  filing: FilingRequestSchema,
  id: SealIdSchema,
});

export type Committed = typeof CommittedSchema.Type;

export const SettingsOutputSchema = Schema.Struct({
  frozen: Schema.Boolean,
  line: Schema.UndefinedOr(Schema.String),
});

export const ReviewInputSchema = Schema.Struct({
  at: EpochMillis,
  capture: Schema.UndefinedOr(RequestIdSchema),
  id: SealIdSchema,
  seal: Schema.UndefinedOr(Schema.toType(Seal)),
  version: Schema.UndefinedOr(Schema.toType(StoreVersion)),
});

export const LaunchOriginSchema = Schema.Struct({
  call: CallIdSchema,
  parent: SessionIdSchema,
});

export const ReviewHoldingSchema = Schema.TaggedUnion({
  Capturing: { requestId: RequestIdSchema },
  Held: { seal: Schema.toType(Seal), version: Schema.toType(StoreVersion) },
  Unheld: {},
});

const HeldReviewContextSchema = Schema.Struct({
  holding: ReviewHoldingSchema.cases.Held,
});

const ReviewContextSchema = Schema.Struct({
  accepted: Schema.UndefinedOr(RequestIdSchema),
  asking: Schema.Array(RequestIdSchema),
  at: EpochMillis,
  holding: ReviewHoldingSchema,
  id: SealIdSchema,
  launches: Schema.Array(LaunchOriginSchema),
  taken: Schema.Array(RequestIdSchema),
});

export type ReviewContext = typeof ReviewContextSchema.Type;

export type Held = ReviewContext & typeof HeldReviewContextSchema.Type;

const RequestSchema = Schema.Struct({ requestId: RequestIdSchema });

export const TakeOriginSchema = Schema.Struct({
  call: CallIdSchema,
  requestId: RequestIdSchema,
});

export const ReviewSchemas = {
  actions: {
    line: { params: LineAnswerSchema },
    trip: { params: RequestSchema },
  },
  context: ReviewContextSchema,
  events: {
    ABANDON: Schema.Struct({
      abandonedBy: SessionIdSchema,
      requestId: RequestIdSchema,
    }),
    GET_SETTINGS_LINE: RequestSchema,
    LAUNCH: LaunchOriginSchema,
    REPORT: Schema.Struct({
      call: ReportRequestSchema.fields.call,
      prose: ReportRequestSchema.fields.prose,
      requestId: RequestIdSchema,
    }),
    STORE_CHANGED: Schema.Struct({}),
    TAKE_ORIGIN: TakeOriginSchema,
    TRANSACT: RequestSchema,
    cancel: RequestSchema,
  },
  input: ReviewInputSchema,
  internalEvents: {
    WINDOW_CHANGED: Schema.Struct({}),
  },
};

const FilingStateInputSchema = Schema.Struct({
  filing: Schema.toType(FilingRequestSchema),
});

const FrozenSettingsInputSchema = Schema.Struct({
  line: Schema.UndefinedOr(Schema.String),
});

const Capturing = {
  schemas: {
    context: Schema.Struct({ holding: ReviewHoldingSchema.cases.Capturing }),
  },
};

const Leaf = {};

export const ClosingTurnSchema = Schema.TaggedUnion({
  Epilogue: {},
  File: FilingInputSchema.fields,
  Restore: IdInputSchema.fields,
  Transact: RequestInputSchema.fields,
});

export const ClosingInputSchema = Schema.Struct({
  seal: Schema.toType(Seal),
  turn: ClosingTurnSchema,
});

export const ReviewStates = {
  capturing: Capturing,
  closing: {
    id: "review.closing",
    schemas: { context: HeldReviewContextSchema },
    states: {
      finishing: { schemas: { input: ClosingTurnSchema } },
      idle: Leaf,
    },
  },
  discarded: Leaf,
  open: {
    id: "review.open",
    schemas: { context: HeldReviewContextSchema },
    states: {
      settings: {
        states: {
          frozen: { schemas: { input: FrozenSettingsInputSchema } },
          loading: Leaf,
          unloaded: Leaf,
        },
      },
      window: {
        states: {
          classify: Leaf,
          drain: Leaf,
          locked: Leaf,
          normal: Leaf,
        },
      },
      work: {
        states: {
          filing: { schemas: { input: FilingStateInputSchema } },
          idle: Leaf,
          restoring: Leaf,
          transacting: { schemas: { input: RequestSchema } },
        },
      },
    },
  },
  restore: Leaf,
  sealed: { id: "review.sealed", schemas: {} },
} as const;
