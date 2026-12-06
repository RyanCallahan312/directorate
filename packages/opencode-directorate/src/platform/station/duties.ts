import { Context } from "effect";
import type { Effect, Option, Scope, Stream } from "effect";

import type { HostEvent, Leased, Refused } from "#platform/station/protocol.ts";
import type { LeaseToken } from "#records/lease/token.ts";

export const stationDuties = (
  acquire: Effect.Effect<Leased | Refused, Error, Scope.Scope>,
  lost: (token: LeaseToken) => Effect.Effect<void>,
  boot: Effect.Effect<void, Error>,
  subscribe: Stream.Stream<HostEvent, Error>,
  applyEvent: (event: HostEvent) => Effect.Effect<void, Error>,
  holder: Effect.Effect<Option.Option<Refused>, Error>
) => ({ acquire, applyEvent, boot, holder, lost, subscribe });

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
