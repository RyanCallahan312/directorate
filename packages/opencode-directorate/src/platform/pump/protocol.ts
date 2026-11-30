import { Schema } from "effect";

import { ClaimKeySchema } from "../claims.ts";
import { RequestIdSchema } from "../reply-channel.ts";

/** What a queued entry asks of the actor: a command awaiting its answer, an event told, or only that it runs. */
export const KindSchema = Schema.Literals(["ask", "tell", "watch"]);

export const isTell = Schema.is(KindSchema.pick(["tell"]));

export const isWatch = Schema.is(KindSchema.pick(["watch"]));

/** A command, a told event, or an observer, queued on a Pump; a command's body waits on the Pump's desk. */
export class Queued extends Schema.TaggedClass<
  Queued,
  { readonly brand: unique symbol }
>()("Queued", { id: RequestIdSchema, kind: KindSchema }) {}

/** A handover another activation asked for: the Pump stops after what is queued ahead of it. */
export class StepDown extends Schema.TaggedClass<
  StepDown,
  { readonly brand: unique symbol }
>()("StepDown", {}) {}

/** An eviction, or the activation draining or standing down: the Pump stops after what is queued ahead of it. */
export class Close extends Schema.TaggedClass<
  Close,
  { readonly brand: unique symbol }
>()("Close", { flush: Schema.Boolean }) {}

export const EntrySchema = Schema.Union([Queued, StepDown, Close]).pipe(
  Schema.toTaggedUnion("_tag")
);

export type Entry = typeof EntrySchema.Type;

export const isQueued = EntrySchema.isAnyOf(["Queued"]);

/** How a queued entry ends for its caller. */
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

/**
 * The entry did not run and is submitted again: on a fresh Pump when the one it queued on stopped before it ran
 * (`requeue`), or on a freshly hydrated actor when the actor stopped before it admitted it (`rehydrate`, once).
 */
const ResubmittedSchema = Schema.Literals(["requeue", "rehydrate"]);

export const isResubmitted = SettledSchema.isAnyOf(["Requeue", "Rehydrate"]);

const isUnservedRequeue = SettledSchema.isAnyOf(["Requeue"]);

export const resubmission = (
  result: typeof Settlement.Requeue | typeof Settlement.Rehydrate
) => (isUnservedRequeue(result) ? "requeue" : "rehydrate");

/** One attempt of `submit` ended without running its entry; `submit` retries it within that reason's budget. */
export class Resubmit extends Schema.TaggedError<
  Resubmit,
  { readonly brand: unique symbol }
>()("Resubmit", { key: Schema.String, reason: ResubmittedSchema }) {}

export const isResubmit = Schema.is(Resubmit);

/** What a freshness check found: nothing to adopt or adopted, the actor stopped, or the change refused. */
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

/** What offering a command found. */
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

/** What one claim attempt found: the claim, another holder, or a refusal (fenced, or standing down). */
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

/**
 * A Pump: its key's claim and the token it holds it with, the claim attempts so far, the FIFO of what waits (entries by
 * request id, a handover, a close), the command in hand, whether the actor it fronts has ended, and whether stopping it
 * tells it first.
 */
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

/** The Pump's holder token, as its context names it. */
export const HolderSchema = Schema.Struct({ holder: Schema.String });

export const FlushInput = Schema.Struct({ flush: Schema.Boolean });

/** The settle action's params: `ids` end as `outcome`. */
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
