import type { Effect } from "effect";
import { Schema } from "effect";

import { CallIdSchema, SessionIdSchema } from "../../platform/host-id.ts";
import { RequestIdSchema } from "../../platform/platform.ts";
import { Count, EpochMillis } from "../../platform/stored.ts";
import { StoreVersion } from "../../records/records.ts";
import { ProseSchema, ToolCall } from "../../seal/door.ts";
import { Seal } from "../../seal/record.ts";
import { SealIdSchema } from "../../seal/seal-id.ts";

export const OutcomeSchema = Schema.Literals([
  "revised",
  "unchanged",
  "refused",
  "filed",
  "cancelled",
]);

export const TransactedSchema = Schema.Struct({
  at: EpochMillis,
  outcome: OutcomeSchema,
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

export const AutoReportRequestSchema = Schema.TaggedStruct("AutoReport", {
  abandonedBy: Schema.UndefinedOr(SessionIdSchema),
  reason: Schema.String,
  requestId: Schema.UndefinedOr(RequestIdSchema),
});

export const FilingRequestSchema = Schema.Union([
  ReportRequestSchema,
  AutoReportRequestSchema,
]).pipe(Schema.toTaggedUnion("_tag"));

export type FilingRequest = typeof FilingRequestSchema.Type;

export const RefreshRequestSchema = Schema.Struct({
  call: ToolCall,
  requestId: RequestIdSchema,
});

export type RefreshRequest = typeof RefreshRequestSchema.Type;

export const LineAnswerSchema = Schema.Struct({
  line: Schema.UndefinedOr(Schema.String),
  requestIds: Schema.Array(RequestIdSchema),
  served: Schema.Boolean,
});

export const CommittedSchema = Schema.Struct({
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

export const FreshInputSchema = Schema.Struct({
  id: SealIdSchema,
  version: Schema.UndefinedOr(Schema.toType(StoreVersion)),
});

export const FilingInputSchema = Schema.Struct({
  filing: Schema.UndefinedOr(FilingRequestSchema),
  id: SealIdSchema,
});

export const RefreshInputSchema = Schema.Struct({
  id: SealIdSchema,
  refresh: Schema.UndefinedOr(RefreshRequestSchema),
});

export type Committed = typeof CommittedSchema.Type;

export const FreshOutputSchema = Schema.Struct({
  at: EpochMillis,
  changed: Schema.Boolean,
});

export const SettingsOutputSchema = Schema.Struct({
  frozen: Schema.Boolean,
  line: Schema.UndefinedOr(Schema.String),
});

export const ProbeOutputSchema = Schema.Boolean;

export const EpilogueOutputSchema = Schema.Void;

export const ForeignRecoveryLifetimeValueSchema = Schema.Undefined;

export const DueSchema = Schema.Struct({
  fresh: Schema.Boolean,
  overdue: Schema.Boolean,
  reconcile: Schema.Boolean,
  vigil: Schema.Boolean,
});

export const ReviewRecoveryTurnSchema = Count.pipe(
  Schema.brand("ReviewRecoveryTurn")
);

const ForeignCorrelation = {
  holder: RequestIdSchema,
  turn: ReviewRecoveryTurnSchema,
  version: Schema.toType(StoreVersion),
};

export const ForeignTurnSchema = Schema.Struct({
  ...ForeignCorrelation,
  id: SealIdSchema,
  seal: Schema.toType(Seal),
});

export const ForeignOutcomeSchema = Schema.Struct({
  ...ForeignCorrelation,
  result: Schema.UndefinedOr(TransactedSchema),
});

export const ReviewInputSchema = Schema.Struct({
  at: EpochMillis,
  capture: Schema.UndefinedOr(RequestIdSchema),
  holder: RequestIdSchema,
  id: SealIdSchema,
  loadedAt: EpochMillis,
  owed: Schema.Boolean,
  quiet: Schema.Boolean,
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

export const ReviewContextSchema = Schema.Struct({
  accepted: Schema.UndefinedOr(RequestIdSchema),
  asking: Schema.Array(RequestIdSchema),
  at: EpochMillis,
  due: DueSchema,
  foreignTurn: ReviewRecoveryTurnSchema,
  holder: RequestIdSchema,
  holding: ReviewHoldingSchema,
  id: SealIdSchema,
  launches: Schema.Array(LaunchOriginSchema),
  loadedAt: EpochMillis,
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
    recoverForeign: { params: ForeignTurnSchema },
    trip: { params: RequestSchema },
  },
  context: ReviewContextSchema,
  events: {
    AUTO_REPORT: Schema.Struct({
      abandonedBy: Schema.UndefinedOr(SessionIdSchema),
      reason: Schema.String,
      requestId: RequestIdSchema,
    }),
    GET_SETTINGS_LINE: RequestSchema,
    LAUNCH: LaunchOriginSchema,
    RECONCILE: Schema.Struct({}),
    RECOVERED_FOREIGN: ForeignOutcomeSchema,
    REFRESH: RefreshRequestSchema,
    REPORT: Schema.Struct({
      call: ReportRequestSchema.fields.call,
      prose: ReportRequestSchema.fields.prose,
      requestId: RequestIdSchema,
    }),
    STORE_CHANGED: Schema.Struct({}),
    TAKE_ORIGIN: TakeOriginSchema,
    TRANSACT: RequestSchema,
    YIELD: Schema.Struct({}),
    cancel: RequestSchema,
  },
  input: ReviewInputSchema,
  internalEvents: {
    CLOCK_SYNC: Schema.Struct({}),
    WINDOW_CHANGED: Schema.Struct({}),
  },
};

const FilingStateInputSchema = Schema.Struct({
  filing: Schema.toType(FilingRequestSchema),
});

const RefreshStateInputSchema = Schema.Struct({
  refresh: Schema.toType(RefreshRequestSchema),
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

export const ReviewStates = {
  capturing: Capturing,
  closing: {
    id: "review.closing",
    schemas: { context: HeldReviewContextSchema },
    states: {
      filing: { schemas: { input: FilingStateInputSchema } },
      finishing: Leaf,
      idle: Leaf,
      refreshing: { schemas: { input: RefreshStateInputSchema } },
      restoring: Leaf,
      transacting: { schemas: { input: RequestSchema } },
    },
  },
  discarded: Leaf,
  open: {
    id: "review.open",
    schemas: { context: HeldReviewContextSchema },
    states: {
      hold: { states: { halted: Leaf, held: Leaf } },
      settings: {
        states: {
          frozen: { schemas: { input: FrozenSettingsInputSchema } },
          loading: Leaf,
          unloaded: Leaf,
        },
      },
      watch: { states: { armed: Leaf } },
      window: {
        states: {
          classify: Leaf,
          drain: Leaf,
          locked: Leaf,
          normal: Leaf,
          overdue: Leaf,
        },
      },
      work: {
        states: {
          filing: { schemas: { input: FilingStateInputSchema } },
          freshening: Leaf,
          idle: Leaf,
          probing: Leaf,
          reconciling: Leaf,
          reconcilingForeign: { schemas: { input: ForeignTurnSchema } },
          refreshing: { schemas: { input: RefreshStateInputSchema } },
          restoring: Leaf,
          transacting: { schemas: { input: RequestSchema } },
          waking: Leaf,
        },
      },
    },
  },
  restore: Leaf,
  sealed: { id: "review.sealed", schemas: {} },
  yielded: Leaf,
} as const;
