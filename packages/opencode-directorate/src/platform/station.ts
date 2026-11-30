import { createEffectActor } from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import { Context, Deferred, Effect, Exit, Layer, Scope } from "effect";

import { beforeHookDeadline } from "./hook-deadline.ts";
import { hostLocationKey, HostLocationKeySchema } from "./host-record.ts";
import type { HostLocationKey } from "./host-record.ts";
import { Host } from "./host.ts";
import { Mailroom, TOOL_DEADLINE } from "./mailroom.ts";
import type { SessionHints } from "./session-hints.ts";
import {
  StationBoot,
  StationDuties,
  StationLease,
  StationTap,
} from "./station/duties.ts";
import { HeldLeaseScope, leaseScopeUnder } from "./station/lease-scope.ts";
import { stationMachine } from "./station/machine/machine.ts";
import {
  hookDispositionKnown,
  hooksServing,
  stationQuiescent,
  stationStarting,
  toolDispositionKnown,
  toolRefusal,
  toolsReady,
  untilStationDecides,
} from "./station/machine/selectors.ts";
import type { StationSnapshot } from "./station/machine/selectors.ts";
import { StreamItems } from "./station/stream-items.ts";
import { TapScope } from "./station/tap-shares.ts";
import { untapping } from "./station/taps.ts";
import { ActivationAdmission } from "./tool.ts";

export { stationDuties, StationDuties, TappedAt } from "./station/duties.ts";

export { stationMachine } from "./station/machine/machine.ts";

export {
  isShipShare,
  LeaseUnavailable,
  Leased,
  Refused,
  ServerElsewhere,
  SHARE_DEADLINE,
  ShareSchema,
  STANDBY_RECHECK,
  StationNotReady,
  TAP_BACKOFF,
  Unavailable,
} from "./station/protocol.ts";

export type { HostEvent, Share } from "./station/protocol.ts";

type Started = Deferred.Deferred<EffectActor<typeof stationMachine>>;

const installStation = (
  location: HostLocationKey,
  activationScope: Scope.Scope,
  started: Started,
  services: Context.Context<Mailroom | SessionHints>
) =>
  Effect.gen(function* startStation() {
    const duties = yield* StationDuties;
    const mailroom = Context.get(services, Mailroom);
    const stationScope = yield* Scope.fork(activationScope, "sequential");
    const holding = leaseScopeUnder(mailroom.afterDrain);

    const actor = yield* createEffectActor(stationMachine, {
      input: { activation: mailroom.epoch, location },
    }).pipe(
      Effect.provideService(HeldLeaseScope, holding),
      Effect.provideService(StationBoot, duties),
      Effect.provideService(StationLease, duties),
      Effect.provideService(StationTap, duties),
      Effect.provide(StreamItems.layer),
      Effect.provideService(TapScope, stationScope),
      Effect.provideContext(services),
      Scope.provide(stationScope)
    );

    yield* mailroom.watch(() => stationQuiescent(actor.getSnapshot()));

    const stop = Scope.close(stationScope, Exit.void).pipe(
      Effect.andThen(untapping(location, mailroom.epoch))
    );

    yield* mailroom.beforeClose(stop);
    yield* Effect.addFinalizer(() => stop);
    yield* Deferred.succeed(started, actor);
  });

const makeAt = (location: HostLocationKey) =>
  Effect.gen(function* make() {
    const activationScope = yield* Effect.scope;
    const services = yield* Effect.context<Mailroom | SessionHints>();
    const started = yield* Deferred.make<EffectActor<typeof stationMachine>>();

    const once = (pass: (snapshot: StationSnapshot) => boolean) =>
      Deferred.await(started).pipe(
        Effect.flatMap((actor) => untilStationDecides(actor, pass))
      );

    return {
      admit: once(toolDispositionKnown).pipe(
        Effect.timeoutOrElse({
          duration: TOOL_DEADLINE,
          orElse: () => Effect.fail(stationStarting),
        }),
        Effect.flatMap((snapshot) =>
          toolsReady(snapshot)
            ? Effect.void
            : Effect.fail(toolRefusal(snapshot))
        )
      ),
      serving: once(hookDispositionKnown).pipe(
        Effect.map(hooksServing),
        beforeHookDeadline("the activation's lease"),
        Effect.orElseSucceed(() => false)
      ),
      start: installStation(location, activationScope, started, services),
    };
  });

const make = Effect.flatMap(Effect.service(Host), (host) =>
  makeAt(hostLocationKey(host.location))
);

export class Station extends Context.Service<
  Station,
  Effect.Success<ReturnType<typeof makeAt>>
>()("directorate/Station") {
  static readonly gated = <E, R>(station: Layer.Layer<Station, E, R>) =>
    Layer.effect(
      ActivationAdmission,
      Effect.map(Effect.service(Station), (built) => ({
        admit: () => built.admit,
        serving: () => built.serving,
      }))
    ).pipe(Layer.provideMerge(station));

  static readonly layer = Station.gated(Layer.effect(Station, make));

  static readonly layerAt = (location: string) =>
    Station.gated(
      Layer.effect(Station, makeAt(HostLocationKeySchema.make(location)))
    );
}
