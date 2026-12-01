import { Schema } from "effect";

import { MessageIdSchema, SessionIdSchema } from "../../platform/host-id.ts";
import { RequestIdSchema } from "../../platform/reply-channel.ts";
import { EpochMillis } from "../../platform/stored.ts";
import { SealIdSchema } from "../../seal/seal-id.ts";
import { ReviewScopeSchema } from "../review/request.ts";
import { ShipIdSchema } from "../review/ship-link.ts";
import { ShipCommandSchema } from "./command.ts";
import { InboxKindSchema, SettledSchema } from "./handoff.ts";

export const MessageID = Schema.toType(MessageIdSchema);

export const SessionID = Schema.toType(SessionIdSchema);

export const JobKindSchema = Schema.Literals([
  "command",
  "event",
  "hook",
  "render",
  "internal",
]);

export const isCommandJob = Schema.is(JobKindSchema.pick(["command"]));

export const isEventJob = Schema.is(JobKindSchema.pick(["event"]));

export const isHookJob = Schema.is(JobKindSchema.pick(["hook"]));

export const isRenderJob = Schema.is(JobKindSchema.pick(["render"]));

export const TriggerFields = {
  command: {
    attachments: Schema.Boolean,
    command: Schema.toType(ShipCommandSchema),
  },
  enqueued: { id: MessageID, kind: InboxKindSchema },
  idle: { seen: Schema.Record(SessionID, EpochMillis) },
  reconcile: { failed: Schema.optional(Schema.String) },
  sealed: {
    recheckOf: Schema.optional(SealIdSchema),
    scope: Schema.optional(ReviewScopeSchema),
    seal: SealIdSchema,
    ship: Schema.optional(ShipIdSchema),
  },
  settled: SettledSchema.fields,
  terminal: {
    at: EpochMillis,
    reason: Schema.optional(Schema.String),
  },
};

export class CommandTrigger extends Schema.TaggedClass<
  CommandTrigger,
  { readonly brand: unique symbol }
>()("Command", TriggerFields.command) {}

export class SealedTrigger extends Schema.TaggedClass<
  SealedTrigger,
  { readonly brand: unique symbol }
>()("Sealed", TriggerFields.sealed) {}

export class SettledTrigger extends Schema.TaggedClass<
  SettledTrigger,
  { readonly brand: unique symbol }
>()("Settled", TriggerFields.settled) {}

export class EnqueuedTrigger extends Schema.TaggedClass<
  EnqueuedTrigger,
  { readonly brand: unique symbol }
>()("Enqueued", TriggerFields.enqueued) {}

export class TerminalTrigger extends Schema.TaggedClass<
  TerminalTrigger,
  { readonly brand: unique symbol }
>()("Terminal", TriggerFields.terminal) {}

export class MovedTrigger extends Schema.TaggedClass<
  MovedTrigger,
  { readonly brand: unique symbol }
>()("Moved", {}) {}

export class DeletedTrigger extends Schema.TaggedClass<
  DeletedTrigger,
  { readonly brand: unique symbol }
>()("Deleted", {}) {}

export class IdleTrigger extends Schema.TaggedClass<
  IdleTrigger,
  { readonly brand: unique symbol }
>()("Idle", TriggerFields.idle) {}

export class PauseVerdict extends Schema.TaggedClass<
  PauseVerdict,
  { readonly brand: unique symbol }
>()("Pause", { reason: Schema.String }) {}

export class UnqueueVerdict extends Schema.TaggedClass<
  UnqueueVerdict,
  { readonly brand: unique symbol }
>()("Unqueue", { reason: Schema.String }) {}

export class UnplanVerdict extends Schema.TaggedClass<
  UnplanVerdict,
  { readonly brand: unique symbol }
>()("Unplan", {}) {}

export const VerdictSchema = Schema.Union([
  PauseVerdict,
  UnqueueVerdict,
  UnplanVerdict,
]).pipe(Schema.toTaggedUnion("_tag"));

export type Verdict = typeof VerdictSchema.Type;

export class RenderedTrigger extends Schema.TaggedClass<
  RenderedTrigger,
  { readonly brand: unique symbol }
>()("Rendered", { plan: MessageID, verdict: VerdictSchema }) {}

export class ReconcileTrigger extends Schema.TaggedClass<
  ReconcileTrigger,
  { readonly brand: unique symbol }
>()("Reconcile", TriggerFields.reconcile) {}

export const TriggerSchema = Schema.Union([
  CommandTrigger,
  SealedTrigger,
  SettledTrigger,
  EnqueuedTrigger,
  TerminalTrigger,
  MovedTrigger,
  DeletedTrigger,
  IdleTrigger,
  ReconcileTrigger,
  RenderedTrigger,
]).pipe(Schema.toTaggedUnion("_tag"));

export const JobSchema = Schema.Struct({
  inquired: Schema.Boolean,
  kind: JobKindSchema,
  label: Schema.String,
  requestId: Schema.optional(RequestIdSchema),
  trigger: TriggerSchema,
});

export type Job = typeof JobSchema.Type;

export const isCommandTrigger = TriggerSchema.isAnyOf(["Command"]);

export const isDeletedTrigger = TriggerSchema.isAnyOf(["Deleted"]);
