import { Duration, Schema } from "effect";

import { ServerElsewhere } from "../../platform/platform.ts";

export const leaseBeatInterval = Duration.seconds(15);

export class LeaseGranted extends Schema.TaggedClass<
  LeaseGranted,
  { readonly brand: unique symbol }
>()("Granted", { token: Schema.String }) {}

/** A live holder in another process (`host` when it is another machine sharing the root): the lease was refused. */
/** The live holder that refused it. */
export class HeldElsewhere extends Schema.TaggedClass<
  HeldElsewhere,
  { readonly brand: unique symbol }
>()("HeldElsewhere", {
  host: Schema.optionalKey(Schema.String),
  pid: Schema.Finite,
}) {
  /** The error tools and commands return while this server is on standby. */
  get error() {
    return this.host === undefined
      ? new ServerElsewhere({ pid: this.pid })
      : new ServerElsewhere({ host: this.host, pid: this.pid });
  }
}

export const LeaseOutcomeSchema = Schema.Union([
  LeaseGranted,
  HeldElsewhere,
]).pipe(Schema.toTaggedUnion("_tag"));

export type LeaseOutcome = typeof LeaseOutcomeSchema.Type;

/** Why it could not be placed. */
export class LeaseUnplaced extends Schema.TaggedError<
  LeaseUnplaced,
  { readonly brand: unique symbol }
>()("LeaseUnplaced", { message: Schema.String }) {}

/** This process placed the lease. */
export class Placed extends Schema.TaggedClass<
  Placed,
  { readonly brand: unique symbol }
>()("Placed", {}) {}

export const PlacementSchema = Schema.Union([
  Placed,
  HeldElsewhere,
  LeaseUnplaced,
]).pipe(Schema.toTaggedUnion("_tag"));

export class AwaitingPlacement extends Schema.TaggedClass<
  AwaitingPlacement,
  { readonly brand: unique symbol }
>()("AwaitingPlacement", {}) {}

export class ReleaseAfterPlacement extends Schema.TaggedClass<
  ReleaseAfterPlacement,
  { readonly brand: unique symbol }
>()("ReleaseAfterPlacement", {}) {}

export const PlacementEvidence = Schema.Union([
  AwaitingPlacement,
  ReleaseAfterPlacement,
  ...PlacementSchema.members,
]).pipe(Schema.toTaggedUnion("_tag"));

export const releaseQueued = PlacementEvidence.isAnyOf([
  "ReleaseAfterPlacement",
]);

/** One root's lease, as the holding machine names it: the root, and the token this process holds it with. */
export const LeaseInputSchema = Schema.Struct({
  root: Schema.String,
  token: Schema.String,
});

export const HoldingContextSchema = Schema.Struct({
  ...LeaseInputSchema.fields,
  placement: Schema.toType(PlacementEvidence),
});

export const PlaceOutputSchema = Schema.toType(PlacementSchema);

export const BeatOutputSchema = Schema.TaggedUnion({
  LeaseKept: {},
  LeaseLost: {},
});

export const VacateOutputSchema = Schema.Void;
