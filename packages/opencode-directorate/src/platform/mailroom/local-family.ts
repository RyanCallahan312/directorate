import { sendAndAwait } from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import { Deferred, Effect, Option } from "effect";
import type { AnyActorLogic, EventFromLogic, SnapshotFrom } from "xstate";

import type { ClaimKey } from "#platform/claims/claim-key.ts";
import type { Pumps } from "#platform/mailroom/keyed-actor-family.ts";
import { isLive, liveActor, send } from "#platform/mailroom/pump/handle.ts";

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
  const served = (key: K) =>
    Option.fromNullishOr(pumps.get(claim(key))).pipe(
      Option.filter(isLive<TLogic, K, HE>),
      Option.flatMap(liveActor<TLogic, K, HE>)
    );

  return {
    actor: (key: K) =>
      Effect.sync(() =>
        Option.fromNullishOr(pumps.get(claim(key))).pipe(
          Option.flatMap(liveActor)
        )
      ),
    direct: directReceipt(served),
    evict: (key: K) =>
      Effect.suspend(() => {
        const handle = pumps.get(claim(key));

        if (!handle) {
          return Effect.void;
        }

        send(handle, { type: "CLOSE" });

        return Deferred.await(handle.stopped).pipe(Effect.asVoid);
      }),
    keys: Effect.sync(() =>
      pumps.values().flatMap((handle) => (isLive(handle) ? [handle.key] : []))
    ),
    peekWith: <A>(key: K, select: (snapshot: SnapshotFrom<TLogic>) => A) =>
      Effect.sync(() =>
        served(key).pipe(Option.map((actor) => select(actor.getSnapshot())))
      ),
  };
};
