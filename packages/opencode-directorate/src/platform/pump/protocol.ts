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

/** The command in hand: how often it was offered, and whether its caller gave up on it. */
const ServingSchema = Schema.Struct({
  cancelled: Schema.Boolean,
  id: RequestIdSchema,
  offers: Schema.Finite,
});

export type Serving = typeof ServingSchema.Type;

/** How a queued entry ends for its caller. */
export const SettledSchema = Schema.Literals([
  "answered",
  "delivered",
  "requeue",
  "rehydrate",
  "notAdmitted",
  "writerStopped",
  "failed",
  "cancelled",
]);

export type Settled = typeof SettledSchema.Type;

/**
 * The entry did not run and is submitted again: on a fresh Pump when the one it queued on stopped before it ran
 * (`requeue`), or on a freshly hydrated actor when the actor stopped before it admitted it (`rehydrate`, once).
 */
const ResubmittedSchema = SettledSchema.pick(["requeue", "rehydrate"]);

export const isResubmitted = Schema.is(ResubmittedSchema);

/** One attempt of `submit` ended without running its entry; `submit` retries it within that reason's budget. */
export class Resubmit extends Schema.TaggedError<
  Resubmit,
  { readonly brand: unique symbol }
>()("Resubmit", { key: Schema.String, reason: ResubmittedSchema }) {}

export const isResubmit = Schema.is(Resubmit);

/** What a freshness check found: nothing to adopt or adopted, the actor stopped, or the change refused. */
export const FreshSchema = Schema.Literals(["ok", "stopped", "rejected"]);

export const isFresh = Schema.is(FreshSchema.pick(["ok"]));

export const isStoppedFresh = Schema.is(FreshSchema.pick(["stopped"]));

/** What offering a command found. */
export const OfferSchema = Schema.Literals([
  "admitted",
  "told",
  "busy",
  "ignored",
  "stopped",
  "rejected",
]);

export const isAdmitted = Schema.is(OfferSchema.pick(["admitted"]));

export const isTold = Schema.is(OfferSchema.pick(["told"]));

export const isBusy = Schema.is(OfferSchema.pick(["busy"]));

export const isStoppedOffer = Schema.is(OfferSchema.pick(["stopped"]));

/** What one claim attempt found: the claim, another holder, or a refusal (fenced, or standing down). */
export const AttemptSchema = Schema.Literals(["granted", "held", "refused"]);

export const isGrantedAttempt = Schema.is(AttemptSchema.pick(["granted"]));

export const isHeld = Schema.is(AttemptSchema.pick(["held"]));

/**
 * A Pump: its key's claim and the token it holds it with, the claim attempts so far, the FIFO of what waits (entries by
 * request id, a handover, a close), the command in hand, whether the actor it fronts has ended, and whether stopping it
 * tells it first.
 */
export const PumpContextSchema = Schema.Struct({
  claim: ClaimKeySchema,
  ended: Schema.Boolean,
  flush: Schema.Boolean,
  holder: Schema.String,
  queue: Schema.Array(EntrySchema),
  serving: Schema.UndefinedOr(ServingSchema),
  tries: Schema.Finite,
});

export type PumpContext = typeof PumpContextSchema.Type;

export const IdSchema = Schema.Struct({ id: RequestIdSchema });

/** The Pump's holder token, as its context names it. */
export const HolderSchema = Schema.Struct({ holder: Schema.String });
