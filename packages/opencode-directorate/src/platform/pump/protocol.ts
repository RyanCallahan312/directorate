import { Schema } from "effect";

import { ClaimKeySchema } from "../claims.ts";
import { RequestIdSchema } from "../reply-channel.ts";

export const KindSchema = Schema.Literals(["ask", "tell", "watch"]);

export const isTell = Schema.is(KindSchema.pick(["tell"]));

export const isWatch = Schema.is(KindSchema.pick(["watch"]));

export class Queued extends Schema.TaggedClass<
  Queued,
  { readonly brand: unique symbol }
>()("Queued", { id: RequestIdSchema, kind: KindSchema }) {}

export class StepDown extends Schema.TaggedClass<
  StepDown,
  { readonly brand: unique symbol }
>()("StepDown", {}) {}

export class Close extends Schema.TaggedClass<
  Close,
  { readonly brand: unique symbol }
>()("Close", { flush: Schema.Boolean }) {}

export const EntrySchema = Schema.Union([Queued, StepDown, Close]).pipe(
  Schema.toTaggedUnion("_tag")
);

export type Entry = typeof EntrySchema.Type;

export const isQueued = EntrySchema.isAnyOf(["Queued"]);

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
>()("Resubmit", { key: Schema.String, reason: ResubmittedSchema }) {}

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
  ActivationRefused: {},
  AlreadyHeld: {},
  ClaimTaken: {},
});

export const ClaimAttempt = {
  ActivationRefused: AttemptSchema.cases.ActivationRefused.make({}),
  AlreadyHeld: AttemptSchema.cases.AlreadyHeld.make({}),
  ClaimTaken: AttemptSchema.cases.ClaimTaken.make({}),
};

export const isGrantedAttempt = AttemptSchema.isAnyOf(["ClaimTaken"]);

export const isHeld = AttemptSchema.isAnyOf(["AlreadyHeld"]);

export const PumpContextSchema = Schema.Struct({
  cancelled: Schema.Boolean,
  claim: ClaimKeySchema,
  ended: Schema.Boolean,
  holder: Schema.String,
  offers: Schema.Finite,
  queue: Schema.Array(EntrySchema),
  tries: Schema.Finite,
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

export const HolderSchema = Schema.Struct({ holder: Schema.String });

export const FlushInput = Schema.Struct({ flush: Schema.Boolean });

export const SettleSchema = Schema.Struct({
  ids: Schema.Array(RequestIdSchema),
  outcome: SettledSchema,
});

export const PumpStates = {
  claiming: { states: { asking: {}, waiting: {} } },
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
  stopping: { id: "pump.stopping", schemas: {} },
  yielding: { id: "pump.yielding", schemas: { input: FlushInput } },
} as const;
