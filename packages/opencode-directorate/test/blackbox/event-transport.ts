import { Effect, Queue } from "effect";

export const eventTransport = <Event>() =>
  Queue.unbounded<{ event: Event; ack?: () => void }>().pipe(
    Effect.map((queue) => {
      let acknowledge: (() => void) | undefined;

      return {
        acknowledgeOnNextPull: (ack: (() => void) | undefined) => {
          acknowledge = ack;
        },
        beginPull: () => {
          const previous = acknowledge;
          acknowledge = undefined;
          previous?.();

          return Queue.take(queue);
        },
        enqueue: (event: Event, ack: () => void) =>
          Queue.offer(queue, { ack, event }),
        post: (event: Event) => Queue.offerUnsafe(queue, { event }),
      };
    })
  );
