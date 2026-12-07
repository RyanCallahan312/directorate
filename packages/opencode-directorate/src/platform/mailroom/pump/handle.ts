import type { EffectActor } from "@xstate/effect";
import { Deferred, Effect, Option, Ref } from "effect";
import type { Cause, Scope } from "effect";
import type { AnyActorLogic, EventFromLogic } from "xstate";

import type { ClaimKey } from "#platform/claims/claim-key.ts";
import { newEnvelopeTable } from "#platform/mailroom/pump/envelopes.ts";
import type {
  PumpActor,
  PumpEvent,
} from "#platform/mailroom/pump/machine/machine.ts";
import {
  isPumpActive,
  isPumpLive,
} from "#platform/mailroom/pump/machine/selectors.ts";
import type { MailroomError } from "#platform/mailroom/request-failures.ts";

export const newPumpHandle = <TLogic extends AnyActorLogic, K, HE>(
  key: K,
  claim: ClaimKey,
  resource: Scope.Closeable,
  running: (actor: EffectActor<TLogic>) => boolean
) => ({
  aggregate: Ref.makeUnsafe(Option.none<EffectActor<TLogic>>()),
  claim,
  envelopes: newEnvelopeTable<EventFromLogic<TLogic>, HE>(),
  failure: Ref.makeUnsafe(Option.none<Cause.Cause<HE | MailroomError>>()),
  key,
  pump: Ref.makeUnsafe(Option.none<PumpActor>()),
  resource,
  running,
  stopped: Deferred.makeUnsafe<true>(),
});

export type PumpHandle<TLogic extends AnyActorLogic, K, HE> = ReturnType<
  typeof newPumpHandle<TLogic, K, HE>
>;

export const withActor =
  <TLogic extends AnyActorLogic, K, HE>(handle: PumpHandle<TLogic, K, HE>) =>
  <A>(
    onNone: () => Effect.Effect<A>,
    onSome: (actor: EffectActor<TLogic>) => Effect.Effect<A>
  ) =>
    Effect.flatMap(Ref.get(handle.aggregate), Option.match({ onNone, onSome }));

export const liveActor = <TLogic extends AnyActorLogic, K, HE>(
  handle: PumpHandle<TLogic, K, HE>
) => Ref.getUnsafe(handle.aggregate).pipe(Option.filter(handle.running));

export const isLive = <TLogic extends AnyActorLogic, K, HE>(
  handle: PumpHandle<TLogic, K, HE>
) => Option.exists(Ref.getUnsafe(handle.pump), isPumpLive);

export const send = <TLogic extends AnyActorLogic, K, HE>(
  handle: PumpHandle<TLogic, K, HE>,
  event: PumpEvent
) => {
  const pump = Ref.getUnsafe(handle.pump);

  if (Option.isSome(pump) && isPumpActive(pump.value)) {
    pump.value.send(event);
  }
};
