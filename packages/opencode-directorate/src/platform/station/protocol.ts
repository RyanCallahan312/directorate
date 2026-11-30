import type { Plugin } from "@opencode/plugin/effect";
import { Duration, Schema } from "effect";
import type { Stream } from "effect";

import { ActivationIdSchema } from "../activation-id.ts";

export const STANDBY_RECHECK = Duration.seconds(15);
export const TAP_BACKOFF = Duration.seconds(5);
export const SHARE_DEADLINE = Duration.seconds(30);

/** Another OpenCode server process holds the lease: the text a model or user reads in place of a refused tool. */
export class ServerElsewhere extends Schema.TaggedError<
  ServerElsewhere,
  { readonly brand: unique symbol }
>()("ServerElsewhere", {
  host: Schema.optionalKey(Schema.String),
  pid: Schema.Finite,
}) {
  override get message() {
    const on = this.host === undefined ? "" : ` on ${this.host}`;

    return `The Directorate is already running in OpenCode server process ${this.pid}${on}; this server stays on standby and takes over once that process exits. Use the Directorate in that server, or stop it.`;
  }
}

export class LeaseUnavailable extends Schema.TaggedError<
  LeaseUnavailable,
  { readonly brand: unique symbol }
>()("LeaseUnavailable", { message: Schema.String }) {}

export class StationNotReady extends Schema.TaggedError<
  StationNotReady,
  { readonly brand: unique symbol }
>()("StationNotReady", { message: Schema.String }) {}

export class Leased extends Schema.TaggedClass<
  Leased,
  { readonly brand: unique symbol }
>()("Leased", { token: Schema.String }) {}

/** A live holder in another process keeps the lease. */
export class Refused extends Schema.TaggedClass<
  Refused,
  { readonly brand: unique symbol }
>()("Refused", {
  host: Schema.optionalKey(Schema.String),
  pid: Schema.Finite,
}) {
  get error() {
    return this.host === undefined
      ? new ServerElsewhere({ pid: this.pid })
      : new ServerElsewhere({ host: this.host, pid: this.pid });
  }
}

/** The lease could not be read or taken at all (the state root is unwritable): this server stays on standby. */
export class Unavailable extends Schema.TaggedClass<
  Unavailable,
  { readonly brand: unique symbol }
>()("Unavailable", { message: Schema.String }) {
  get error() {
    return new LeaseUnavailable({
      message: `The Directorate cannot take its server lease (${this.message}); this server stays on standby and tries again.`,
    });
  }
}

export const StandingSchema = Schema.Union([
  Schema.toType(Refused),
  Schema.toType(Unavailable),
]).pipe(Schema.toTaggedUnion("_tag"));

export const OutcomeSchema = Schema.Union([
  Schema.toType(Leased),
  Schema.toType(Refused),
  Schema.toType(Unavailable),
]).pipe(Schema.toTaggedUnion("_tag"));

export const isLeased = OutcomeSchema.isAnyOf(["Leased"]);

/** The standing of a server that lost its lease to nobody it can name. */
export const lostLease = Unavailable.make({
  message: "this server lost its lease",
});

/** One of the host's events, as the tap hears it. */
export type HostEvent = Stream.Success<
  ReturnType<Plugin.Context["event"]["subscribe"]>
>;

export const ShareSchema = Schema.Literals(["ship", "review"]);

export type Share = typeof ShareSchema.Type;

/** Whether a share is the ship loop's. */
export const isShipShare = Schema.is(ShareSchema.pick(["ship"]));

export const ItemSchema = Schema.Struct({ item: Schema.Finite });
export const LeaseTokenSchema = Schema.Struct({ lease: Schema.String });
export const StandbyInputSchema = Schema.Struct({ standing: StandingSchema });
export const WindowSchema = Schema.UndefinedOr(Schema.DateTimeUtc);

export const StationAddressSchema = Schema.Struct({
  activation: ActivationIdSchema,
  location: Schema.String,
});

const SubscriptionItemSchema = Schema.Struct({
  ...ItemSchema.fields,
  resubscribed: Schema.Boolean,
});

export const MarkSubscriptionSchema = Schema.Struct({
  ...StationAddressSchema.fields,
  ...SubscriptionItemSchema.fields,
});

export const MarkedSubscriptionSchema = Schema.Struct({
  ...ItemSchema.fields,
  window: WindowSchema,
});

export const RouteItemSchema = Schema.Struct({
  ...ItemSchema.fields,
  ...StationAddressSchema.fields,
  window: WindowSchema,
});

export const TapVerdictSchema = Schema.TaggedUnion({
  ContinueTap: {},
  DrainLocation: {},
});

export const RoutedItemSchema = Schema.Struct({
  ...ItemSchema.fields,
  verdict: TapVerdictSchema,
});

export const continueTap = TapVerdictSchema.cases.ContinueTap.make({});
export const drainLocation = TapVerdictSchema.cases.DrainLocation.make({});
export const isDrainLocation = TapVerdictSchema.isAnyOf(["DrainLocation"]);

const SubscriptionSchema = Schema.Literals(["first", "reopen"]);

export const isResubscription = Schema.is(SubscriptionSchema.pick(["reopen"]));

export const StationContextSchema = Schema.Struct({
  ...StationAddressSchema.fields,
  subscription: SubscriptionSchema,
  window: WindowSchema,
});

const Leaf = {};

export const stationStates = {
  active: {
    states: {
      boot: { states: { failed: Leaf, ready: Leaf, scanning: Leaf } },
      lease: {
        states: {
          holding: {
            id: "stationHolding" as const,
            schemas: { input: LeaseTokenSchema },
          },
        },
      },
      tap: {
        states: {
          backoff: Leaf,
          subscribing: {
            states: {
              handling: { schemas: { input: ItemSchema } },
              idle: Leaf,
              marking: { schemas: { input: SubscriptionItemSchema } },
              opening: Leaf,
            },
          },
        },
      },
    },
  },
  closed: Leaf,
  deposing: { id: "stationDeposing" as const, schemas: {} },
  draining: { id: "stationDraining" as const, schemas: {} },
  leasing: Leaf,
  standby: {
    id: "stationStandby" as const,
    schemas: { input: StandbyInputSchema },
  },
};
