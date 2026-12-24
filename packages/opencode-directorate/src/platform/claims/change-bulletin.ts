import { Context, Effect, Layer, Queue } from "effect";

import type { ClaimKey } from "#platform/claims/claim-key.ts";

const changeBulletin = new Map<ClaimKey, Set<Queue.Queue<true>>>();

export const bulletinTable = () => changeBulletin;

const make = Effect.sync(() => ({
  announce: (key: ClaimKey) =>
    Effect.sync(() => {
      for (const subscriber of changeBulletin.get(key) ?? []) {
        Queue.offerUnsafe(subscriber, true);
      }
    }),
  subscribe: (key: ClaimKey) =>
    Effect.acquireRelease(
      Queue.sliding<true>(1).pipe(
        Effect.tap((queue) =>
          Effect.sync(() => {
            const changeBulletinSubscribers =
              changeBulletin.get(key) ?? new Set<Queue.Queue<true>>();

            changeBulletinSubscribers.add(queue);
            changeBulletin.set(key, changeBulletinSubscribers);
          })
        )
      ),
      (queue) =>
        Effect.sync(() => {
          const subscribers = changeBulletin.get(key);

          if (subscribers === undefined) {
            return;
          }

          subscribers.delete(queue);

          if (subscribers.size === 0) {
            changeBulletin.delete(key);
          }
        })
    ).pipe(Effect.map((queue): Queue.Dequeue<true> => queue)),
}));

export class ChangeBulletin extends Context.Service<
  ChangeBulletin,
  Effect.Success<typeof make>
>()("directorate/ChangeBulletin") {
  static readonly make = make;
  static readonly layer = Layer.effect(this, this.make);
}
