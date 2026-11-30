import { sendAndAwait } from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import { Deferred, Effect, Option } from "effect";
import type { AnyActorLogic, EventFromLogic, SnapshotFrom } from "xstate";

import type { ClaimKey } from "../claims.ts";
import { isLive, liveActor, send } from "../pump/handle.ts";
import type { Pumps } from "./keyed-actor-family.ts";

/**
 * Sends `event` straight to the key's actor while its Pump serves it here, never behind the key's FIFO: true if
 * the actor took it. It never hydrates, claims, or queues: false when no actor is served here (none runs, it is
 * coming up, yielding, or stopping) or the actor stopped or refused the event first.
 */
const directReceipt =
  <TLogic extends AnyActorLogic, K>(
    served: (key: K) => Option.Option<EffectActor<TLogic>>
  ) =>
  (key: K, event: EventFromLogic<TLogic>) =>
    Effect.suspend(() =>
      Option.match(served(key), {
        onNone: () => Effect.succeed(false),
        onSome: (actor) =>
          sendAndAwait(actor, event).pipe(
            Effect.as(true),
            Effect.catchTags({
              ActorStoppedError: () => Effect.succeed(false),
              EventRejectedError: () => Effect.succeed(false),
            })
          ),
      })
    );

export const localFamily = <TLogic extends AnyActorLogic, K, HE>(
  pumps: Pumps<TLogic, K, HE>,
  claim: (key: K) => ClaimKey
) => {
  /** The key's actor while its Pump serves it here. */
  const served = (key: K) =>
    Option.fromNullishOr(pumps.get(claim(key))).pipe(
      Option.filter(isLive<TLogic, K, HE>),
      Option.flatMap(liveActor<TLogic, K, HE>)
    );

  return {
    /**
     * The key's actor, if one runs in this activation now (served, or still stopping); none otherwise. Never
     * hydrates and never claims: a stopped actor is never handed out, so after a handover it is none here.
     */
    actor: (key: K) =>
      Effect.sync(() =>
        Option.fromNullishOr(pumps.get(claim(key))).pipe(
          Option.flatMap(liveActor)
        )
      ),
    direct: directReceipt(served),
    /** Stops the key's actor here, if it runs, after what is queued for it, and releases its claim. */
    evict: (key: K) =>
      Effect.suspend(() => {
        const handle = pumps.get(claim(key));

        if (!handle) {
          return Effect.void;
        }

        send(handle, { flush: false, type: "CLOSE" });

        return Deferred.await(handle.stopped).pipe(Effect.asVoid);
      }),
    /** The keys whose actors run in this activation now. */
    keys: Effect.sync(() =>
      pumps.values().flatMap((handle) => (isLive(handle) ? [handle.key] : []))
    ),
    peekWith: <A>(key: K, select: (snapshot: SnapshotFrom<TLogic>) => A) =>
      Effect.sync(() =>
        served(key).pipe(Option.map((actor) => select(actor.getSnapshot())))
      ),
  };
};
