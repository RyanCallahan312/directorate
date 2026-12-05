import { Context } from "effect";
import type { Effect, Option, Scope, Stream } from "effect";

import type { HostEvent, Leased, Refused } from "#platform/station/protocol.ts";

export const stationDuties = (
  acquire: Effect.Effect<Leased | Refused, unknown, Scope.Scope>,
  lost: (token: string) => Effect.Effect<void>,
  boot: Effect.Effect<void, unknown>,
  subscribe: Stream.Stream<HostEvent, unknown>,
  applyEvent: (event: HostEvent) => Effect.Effect<void, unknown>,
  holder: Effect.Effect<Option.Option<Refused>, unknown>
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
