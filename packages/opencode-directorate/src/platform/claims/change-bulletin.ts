import { Context, Effect, Layer, Queue } from "effect";

import type { ClaimKey } from "#platform/claims/claim-key.ts";

const makeChangeBulletin = () => {
  const changeBulletin = new Map<ClaimKey, Set<Queue.Queue<true>>>();

  return changeBulletin;
};

const bulletins = makeChangeBulletin();

export const bulletinTable = () => bulletins;

const make = Effect.sync(() => ({
  announce: (key: ClaimKey) =>
    Effect.sync(() => {
      for (const subscriber of bulletins.get(key) ?? []) {
        Queue.offerUnsafe(subscriber, true);
      }
    }),
  subscribe: (key: ClaimKey) =>
    Effect.acquireRelease(
      Queue.sliding<true>(1).pipe(
        Effect.tap((queue) =>
          Effect.sync(() => {
            const changeBulletin =
              bulletins.get(key) ?? new Set<Queue.Queue<true>>();

            changeBulletin.add(queue);
            bulletins.set(key, changeBulletin);
          })
        )
      ),
      (queue) =>
        Effect.sync(() => {
          const changeBulletin = bulletins.get(key);

          if (changeBulletin === undefined) {
            return;
          }

          changeBulletin.delete(queue);

          if (changeBulletin.size === 0) {
            bulletins.delete(key);
          }
        })
    ).pipe(Effect.map((queue): Queue.Dequeue<true> => queue)),
}));

export class ChangeBulletin extends Context.Service<
  ChangeBulletin,
  Effect.Success<typeof make>
>()("directorate/ChangeBulletin") {
  static readonly layer = Layer.effect(ChangeBulletin, make);
}
