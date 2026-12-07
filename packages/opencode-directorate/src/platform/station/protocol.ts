import type { Plugin } from "@opencode/plugin/effect";
import { Duration, Schema } from "effect";
import type { Stream } from "effect";

import { ActivationIdSchema } from "#platform/activation-id.ts";
import { HostLocationKeySchema } from "#platform/host/records.ts";
import { LeaseTokenSchema } from "#records/lease/token.ts";

export const STANDBY_RECHECK = Duration.seconds(15);
export const TAP_BACKOFF = Duration.seconds(5);
export const SHARE_DEADLINE = Duration.seconds(30);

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

class LeaseUnavailable extends Schema.TaggedError<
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
>()("Leased", { token: LeaseTokenSchema }) {}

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

export const standbyWithoutLeaseHolder = Unavailable.make({
  message: "this server lost its lease",
});

export type HostEvent = Stream.Success<
  ReturnType<Plugin.Context["event"]["subscribe"]>
>;

export const ItemSchema = Schema.Struct({ item: Schema.Finite });
export const StationEvents = { ITEM: ItemSchema, SUBSCRIBED: ItemSchema };
export const LeaseGuardInputSchema = Schema.Struct({ lease: LeaseTokenSchema });
export const StandbyInputSchema = Schema.Struct({ standing: StandingSchema });

export const StationAddressSchema = Schema.Struct({
  activation: ActivationIdSchema,
  location: HostLocationKeySchema,
});

export const RouteItemSchema = Schema.Struct({
  ...ItemSchema.fields,
  ...StationAddressSchema.fields,
});

const RouteOutcomeSchema = Schema.TaggedUnion({
  ContinueTap: {},
  DrainLocation: {},
});

export const RoutedItemSchema = Schema.Struct({
  ...ItemSchema.fields,
  outcome: RouteOutcomeSchema,
});

export const continueTap = RouteOutcomeSchema.cases.ContinueTap.make({});
export const drainLocation = RouteOutcomeSchema.cases.DrainLocation.make({});
export const isDrainLocation = RouteOutcomeSchema.isAnyOf(["DrainLocation"]);

const Leaf = {};

export const stationStates = {
  active: {
    states: {
      boot: { states: { failed: Leaf, ready: Leaf, scanning: Leaf } },
      lease: {
        states: {
          holding: {
            id: "stationHolding" as const,
            schemas: { input: LeaseGuardInputSchema },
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
