import type { EffectActor } from "@xstate/effect";
import { Deferred, Option } from "effect";
import type { Cause, Effect, Scope } from "effect";
import type { AnyActorLogic, EventFromLogic } from "xstate";

import type { ClaimKey } from "../claims.ts";
import type { MailroomError } from "../mailroom/request-failures.ts";
import { newEnvelopeTable } from "./envelopes.ts";
import type { PumpActor, PumpEvent } from "./machine/machine.ts";
import { isPumpActive, isPumpLive } from "./machine/selectors.ts";

export const newPumpHandle = <TLogic extends AnyActorLogic, K, HE>(
  key: K,
  claim: ClaimKey,
  holder: string,
  resource: Scope.Closeable,
  running: (actor: EffectActor<TLogic>) => boolean
) => ({
  aggregate: Option.none<EffectActor<TLogic>>(),
  claim,
  envelopes: newEnvelopeTable<EventFromLogic<TLogic>, HE>(),
  failure: Option.none<Cause.Cause<HE | MailroomError>>(),
  holder,
  key,
  pump: Option.none<PumpActor>(),
  resource,
  running,
  stopped: Deferred.makeUnsafe<true>(),
});

export type PumpHandle<TLogic extends AnyActorLogic, K, HE> = ReturnType<
  typeof newPumpHandle<TLogic, K, HE>
>;

export const sendToPump = (
  pump: Option.Option<PumpActor>,
  event: PumpEvent
) => {
  for (const actor of Option.toArray(pump)) {
    if (isPumpActive(actor)) {
      actor.send(event);
    }
  }
};

export const withActor =
  <TLogic extends AnyActorLogic, K, HE>(handle: PumpHandle<TLogic, K, HE>) =>
  <A>(
    onNone: () => Effect.Effect<A>,
    onSome: (actor: EffectActor<TLogic>) => Effect.Effect<A>
  ) =>
    Option.match(handle.aggregate, { onNone, onSome });

/** The handle's actor, if it hydrated one that still runs. */
export const liveActor = <TLogic extends AnyActorLogic, K, HE>(
  handle: PumpHandle<TLogic, K, HE>
) => handle.aggregate.pipe(Option.filter(handle.running));

/** Whether the handle's Pump serves its actor now. */
export const isLive = <TLogic extends AnyActorLogic, K, HE>(
  handle: PumpHandle<TLogic, K, HE>
) => Option.exists(handle.pump, isPumpLive);

/** Sends `event` to the handle's Pump unless it has stopped. */
export const send = <TLogic extends AnyActorLogic, K, HE>(
  handle: PumpHandle<TLogic, K, HE>,
  event: PumpEvent
) => sendToPump(handle.pump, event);
