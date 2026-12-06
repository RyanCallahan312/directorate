import { createEffectEventStreamLogic } from "@xstate/effect";
import { Deferred, Effect, Option, Queue, Stream } from "effect";
import type { Cause } from "effect";

import { warnUnlessInterrupted } from "#platform/error.ts";
import { StationTap } from "#platform/station/duties.ts";
import type { HostEvent, StationEvents } from "#platform/station/protocol.ts";
import { StreamItems } from "#platform/station/stream-items.ts";

const announcement = (
  items: StreamItems["Service"],
  type: keyof typeof StationEvents,
  event: Option.Option<HostEvent>
) =>
  Stream.unwrap(
    items
      .enqueue(event)
      .pipe(
        Effect.map(({ gate, item }) =>
          Stream.make({ item, type }).pipe(
            Stream.concat(
              Stream.drain(Stream.fromEffect(Deferred.await(gate)))
            ),
            Stream.ensuring(items.settle(item))
          )
        )
      )
  );

const tap = Effect.gen(function* tap() {
  const items = yield* StreamItems;
  const duties = yield* StationTap;
  const queue = yield* Queue.bounded<HostEvent, Error | Cause.Done>(1);

  yield* duties.subscribe.pipe(
    Stream.runIntoQueue(queue),
    Effect.forkScoped({ startImmediately: true })
  );

  const events = Stream.fromQueue(queue).pipe(
    Stream.tapCause((cause) =>
      Effect.failCause(cause).pipe(
        warnUnlessInterrupted(
          "the host's event stream failed; subscribing again in 5 seconds"
        )
      )
    )
  );

  return announcement(items, "SUBSCRIBED", Option.none()).pipe(
    Stream.concat(
      events.pipe(
        Stream.flatMap((event) =>
          announcement(items, "ITEM", Option.some(event))
        )
      )
    )
  );
});

export const eventsLogic = createEffectEventStreamLogic(Stream.unwrap(tap));
