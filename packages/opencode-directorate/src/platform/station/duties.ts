import { Context, Option } from "effect";
import type { Effect, Scope, Stream } from "effect";

import type { HostEvent, Leased, Refused, Share } from "./protocol.ts";

export const stationDuties = (
  acquire: Effect.Effect<Leased | Refused, unknown, Scope.Scope>,
  lost: (token: string) => Effect.Effect<void>,
  boot: Effect.Effect<void, unknown>,
  gap: (resubscribed: boolean) => Effect.Effect<void>,
  subscribe: Stream.Stream<HostEvent, unknown>,
  hear: (event: HostEvent) => Effect.Effect<void, unknown>,
  apply: (event: HostEvent) => Effect.Effect<void, unknown>,
  holder: Effect.Effect<Option.Option<Refused>, unknown>,
  missed: (share: Share, event: HostEvent) => Effect.Effect<void>
) => ({ acquire, apply, boot, gap, hear, holder, lost, missed, subscribe });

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
  Pick<Duties, "gap" | "subscribe" | "hear" | "apply" | "missed">
>()("directorate/StationTap") {}

export const TappedAt = Context.Reference<Option.Option<string>>(
  "directorate/TappedAt",
  { defaultValue: () => Option.none() }
);
