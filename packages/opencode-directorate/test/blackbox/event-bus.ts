import { Data, Deferred, Effect, Exit, Queue, Stream } from "effect";

/** The host dropped the plugin's event subscription. */
export class SubscriptionDropped extends Data.TaggedError(
  "SubscriptionDropped"
) {}

export type HoldOutcome = "released" | "cancelled";

export interface EventBusOptions {
  /**
   * Runs after each pull takes an event and before the plugin sees it: a host may hold the event here.
   * Returning `"cancelled"` ends the pull without delivering the event or arming/leaving its acknowledgement.
   */
  readonly hold: Effect.Effect<HoldOutcome>;
  /**
   * Whether a pulled event's acknowledgement is armed before `hold`, so an event whose held pull is interrupted is
   * acknowledged by the following pull (the harness), or after it, so it never is (the Ship and Dispatch properties).
   */
  readonly acknowledgeHeld: boolean;
  /** Whether `drop` can fail the waiting pull, as a dropped connection to the host would. */
  readonly droppable: boolean;
}

/**
 * The fake host's event stream. It serves one event per pull and acknowledges an event when the plugin pulls the next
 * one, so an acknowledged event is one the plugin finished handling.
 */
export const hostEventBus = <Event extends { readonly type: string }>({
  acknowledgeHeld,
  droppable,
  hold,
}: EventBusOptions) =>
  Queue.unbounded<{ event: Event; ack?: () => void }>().pipe(
    Effect.map((queue) => {
      let acknowledge: (() => void) | undefined;
      let unacknowledged = 0;
      const pulled = Deferred.makeUnsafe<true>();

      /** Fails the subscription that is waiting for its next event. */
      let dropped = Deferred.makeUnsafe<true>();

      const beginPull = () => {
        const previous = acknowledge;
        acknowledge = undefined;
        previous?.();

        return Queue.take(queue);
      };

      const nextPull = () =>
        droppable
          ? Effect.raceFirst(
              beginPull(),
              Deferred.await(dropped).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    dropped = Deferred.makeUnsafe<true>();
                  })
                ),
                Effect.andThen(Effect.fail(new SubscriptionDropped()))
              )
            )
          : beginPull();

      /** Queues `event`; `acknowledged` runs once the plugin has handled it. */
      const send = (event: Event, acknowledged: () => void) =>
        Effect.suspend(() => {
          unacknowledged += 1;

          return Queue.offer(queue, {
            ack: () => {
              unacknowledged -= 1;
              acknowledged();
            },
            event,
          });
        });

      return {
        /** The host drops the plugin's subscription; events sent from now on wait for the next one. */
        drop: () => {
          Deferred.doneUnsafe(dropped, Exit.succeed(true));
        },
        /** Queues `event` and waits until the plugin has handled it. */
        emit: (event: Event) =>
          Effect.gen(function* emit() {
            const handled = yield* Deferred.make<true>();
            yield* send(event, () => {
              Deferred.doneUnsafe(handled, Exit.succeed(true));
            });
            yield* Deferred.await(handled);
          }),
        /** Whether an event was sent that the plugin has not finished. */
        pending: () => unacknowledged !== 0,
        /** Queues `event` without waiting for it, or acknowledging it. */
        post: (event: Event) => {
          Queue.offerUnsafe(queue, { event });
        },
        /** Settles once the plugin first asks for an event. */
        pulled: Deferred.await(pulled),
        send,
        subscribe: ({ types }: { types?: readonly string[] } = {}) =>
          Stream.unfold(undefined, () =>
            Effect.gen(function* nextEvent() {
              yield* Deferred.succeed(pulled, true);
              const next = yield* nextPull();

              if (acknowledgeHeld) {
                acknowledge = next.ack;
                const outcome = yield* hold;

                if (outcome === "cancelled") {
                  if (acknowledge === next.ack) {
                    acknowledge = undefined;
                  }

                  return yield* Effect.undefined;
                }
              } else {
                const outcome = yield* hold;

                if (outcome === "cancelled") {
                  return yield* Effect.undefined;
                }

                acknowledge = next.ack;
              }

              return [next.event, undefined] as const;
            })
          ).pipe(
            Stream.filter((event) => !types || types.includes(event.type))
          ),
      };
    })
  );

export type EventBus<Event extends { readonly type: string }> = Effect.Success<
  ReturnType<typeof hostEventBus<Event>>
>;
