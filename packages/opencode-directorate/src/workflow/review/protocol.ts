import type { Effect } from "effect";
import { Schema } from "effect";

import { SessionIdSchema } from "../../platform/host-id.ts";
import { RequestIdSchema } from "../../platform/platform.ts";
import { EpochMillis } from "../../platform/stored.ts";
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
