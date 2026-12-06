import { Context, Effect, Schema, Stream } from "effect";
import type { Option, Scope } from "effect";

import type { HostEvent, Leased, Refused } from "#platform/station/protocol.ts";
import type { LeaseToken } from "#records/lease/token.ts";

class StationDutyFailed extends Schema.TaggedError<
  StationDutyFailed,
  { readonly brand: unique symbol }
>()("StationDutyFailed", {
  cause: Schema.Defect(),
  operation: Schema.Literals([
    "acquire",
    "applyEvent",
    "boot",
    "holder",
    "subscribe",
  ]),
}) {
  override get message() {
    return `Station duty failed: ${this.operation}`;
  }
}

export const stationDuties = <
  AcquireError,
  BootError,
  SubscribeError,
  ApplyError,
  HolderError,
>(
  acquire: Effect.Effect<Leased | Refused, AcquireError, Scope.Scope>,
  lost: (token: LeaseToken) => Effect.Effect<void>,
  boot: Effect.Effect<void, BootError>,
  subscribe: Stream.Stream<HostEvent, SubscribeError>,
  applyEvent: (event: HostEvent) => Effect.Effect<void, ApplyError>,
  holder: Effect.Effect<Option.Option<Refused>, HolderError>
) => ({
  acquire: Effect.mapError(
    acquire,
    (cause) => new StationDutyFailed({ cause, operation: "acquire" })
  ),
  applyEvent: (event: HostEvent) =>
    Effect.mapError(
      applyEvent(event),
      (cause) => new StationDutyFailed({ cause, operation: "applyEvent" })
    ),
  boot: Effect.mapError(
    boot,
    (cause) => new StationDutyFailed({ cause, operation: "boot" })
  ),
  holder: Effect.mapError(
    holder,
    (cause) => new StationDutyFailed({ cause, operation: "holder" })
  ),
  lost,
  subscribe: Stream.mapError(
    subscribe,
    (cause) => new StationDutyFailed({ cause, operation: "subscribe" })
  ),
});

type Duties = ReturnType<typeof stationDuties>;

export class StationDuties extends Context.Service<StationDuties, Duties>()(
  "directorate/StationDuties"
) {}

export class StationLease extends Context.Service<
  StationLease,
  Pick<Duties, "acquire" | "lost" | "holder">
>()("directorate/StationLease") {}

export class StationBoot extends Context.Service<
  StationBoot,
  Pick<Duties, "boot">
>()("directorate/StationBoot") {}

export class StationTap extends Context.Service<
  StationTap,
  Pick<Duties, "subscribe" | "applyEvent">
>()("directorate/StationTap") {}
