import { Schema } from "effect";

import { ClaimKeySchema } from "#platform/claims/claim-key.ts";
import { RequestIdSchema } from "#platform/mailroom/reply-channel.ts";
import type { RequestId } from "#platform/mailroom/reply-channel.ts";

export const KindSchema = Schema.Literals(["ask", "tell", "watch"]);

export const isTell = Schema.is(KindSchema.pick(["tell"]));

export const isWatch = Schema.is(KindSchema.pick(["watch"]));

export class Queued extends Schema.TaggedClass<
  Queued,
  { readonly brand: unique symbol }
>()("Queued", { id: RequestIdSchema, kind: KindSchema }) {}

export class Close extends Schema.TaggedClass<
  Close,
  { readonly brand: unique symbol }
>()("Close", {}) {}

export const EntrySchema = Schema.Union([Queued, Close]).pipe(
  Schema.toTaggedUnion("_tag")
);

export type Entry = typeof EntrySchema.Type;

export const isQueued = EntrySchema.isAnyOf(["Queued"]);

export const queuedIds = (queue: readonly Entry[]) =>
  queue.flatMap((entry) => (isQueued(entry) ? [entry.id] : []));

export const queues = (context: PumpContext, id: RequestId) =>
  context.queue.some((entry) => isQueued(entry) && entry.id === id);

export const withoutQueued = (context: PumpContext, id: RequestId) => ({
  ...context,
  queue: context.queue.filter((entry) => !isQueued(entry) || entry.id !== id),
});

export const SettledSchema = Schema.TaggedUnion({
  Answered: {},
  Cancelled: {},
  Delivered: {},
  Failed: {},
  NotAdmitted: {},
  Rehydrate: {},
  Requeue: {},
  WriterStopped: {},
});

export const Settlement = {
  Answered: SettledSchema.cases.Answered.make({}),
  Cancelled: SettledSchema.cases.Cancelled.make({}),
  Delivered: SettledSchema.cases.Delivered.make({}),
  Failed: SettledSchema.cases.Failed.make({}),
  NotAdmitted: SettledSchema.cases.NotAdmitted.make({}),
  Rehydrate: SettledSchema.cases.Rehydrate.make({}),
  Requeue: SettledSchema.cases.Requeue.make({}),
  WriterStopped: SettledSchema.cases.WriterStopped.make({}),
};

export type Settled = typeof SettledSchema.Type;

const ResubmittedSchema = Schema.Literals(["requeue", "rehydrate"]);

export const isResubmitted = SettledSchema.isAnyOf(["Requeue", "Rehydrate"]);

const isUnservedRequeue = SettledSchema.isAnyOf(["Requeue"]);

export const resubmission = (
  result: typeof Settlement.Requeue | typeof Settlement.Rehydrate
) => (isUnservedRequeue(result) ? "requeue" : "rehydrate");

export class Resubmit extends Schema.TaggedError<
  Resubmit,
  { readonly brand: unique symbol }
>()("Resubmit", { key: ClaimKeySchema, reason: ResubmittedSchema }) {}

export const isResubmit = Schema.is(Resubmit);

export const FreshSchema = Schema.TaggedUnion({
  Current: {},
  RefreshRejected: {},
  WriterStoppedDuringRefresh: {},
});

export const Freshness = {
  Current: FreshSchema.cases.Current.make({}),
  RefreshRejected: FreshSchema.cases.RefreshRejected.make({}),
  WriterStoppedDuringRefresh: FreshSchema.cases.WriterStoppedDuringRefresh.make(
    {}
  ),
};

export const isFresh = FreshSchema.isAnyOf(["Current"]);

export const isStoppedFresh = FreshSchema.isAnyOf([
  "WriterStoppedDuringRefresh",
]);

export const OfferSchema = Schema.TaggedUnion({
  Admitted: {},
  EventRejected: {},
  Ignored: {},
  StoppedBeforeAdmission: {},
  Told: {},
  WriterBusy: {},
});

export type Offer = typeof OfferSchema.Type;

export const OfferOutcome = {
  Admitted: OfferSchema.cases.Admitted.make({}),
  EventRejected: OfferSchema.cases.EventRejected.make({}),
  Ignored: OfferSchema.cases.Ignored.make({}),
  StoppedBeforeAdmission: OfferSchema.cases.StoppedBeforeAdmission.make({}),
  Told: OfferSchema.cases.Told.make({}),
  WriterBusy: OfferSchema.cases.WriterBusy.make({}),
};

export const isAdmitted = OfferSchema.isAnyOf(["Admitted"]);

export const isTold = OfferSchema.isAnyOf(["Told"]);

export const isBusy = OfferSchema.isAnyOf(["WriterBusy"]);

export const isStoppedOffer = OfferSchema.isAnyOf(["StoppedBeforeAdmission"]);

export const AttemptSchema = Schema.TaggedUnion({
  AlreadyHeld: {},
  Fenced: {},
  Granted: {},
});

export const ClaimAttempt = {
  AlreadyHeld: AttemptSchema.cases.AlreadyHeld.make({}),
  Fenced: AttemptSchema.cases.Fenced.make({}),
  Granted: AttemptSchema.cases.Granted.make({}),
};

export const isGrantedAttempt = AttemptSchema.isAnyOf(["Granted"]);

export const PumpContextSchema = Schema.Struct({
  cancelled: Schema.UndefinedOr(RequestIdSchema),
  offers: Schema.Finite,
  queue: Schema.Array(EntrySchema),
});

export type PumpContext = typeof PumpContextSchema.Type;

export const IdSchema = Schema.Struct({ id: RequestIdSchema });

export const DeliveryReceiptSchema = Schema.Struct({
  accepted: Schema.UndefinedOr(RequestIdSchema),
  busy: Schema.Boolean,
});

export const FreshResultSchema = Schema.Struct({
  ...IdSchema.fields,
  outcome: FreshSchema,
});

export const OfferResultSchema = Schema.Struct({
  ...IdSchema.fields,
  outcome: OfferSchema,
});

export const AnswerResultSchema = Schema.Struct({
  ...IdSchema.fields,
  answered: Schema.Boolean,
});

export const IdleInputSchema = Schema.Struct({
  ...IdSchema.fields,
  capped: Schema.Boolean,
});

export const SettleSchema = Schema.Struct({
  ids: Schema.Array(RequestIdSchema),
  outcome: SettledSchema,
});

const StopInputSchema = Schema.Struct({
  outcome: Schema.Union([
    SettledSchema.cases.Failed,
    SettledSchema.cases.Requeue,
  ]),
});

export const PumpStates = {
  claiming: {},
  hydrating: { id: "pump.hydrating", schemas: {} },
  live: {
    id: "pump.live",
    schemas: {},
    states: {
      idle: { id: "pump.live.idle", schemas: {} },
      serving: {
        states: {
          answering: { schemas: { input: IdSchema } },
          fresh: { schemas: { input: IdSchema } },
          offering: { schemas: { input: IdSchema } },
          settling: { schemas: { input: IdSchema } },
          waiting: { schemas: { input: IdSchema } },
        },
      },
    },
  },
  stopped: {},
  stopping: { id: "pump.stopping", schemas: { input: StopInputSchema } },
} as const;
