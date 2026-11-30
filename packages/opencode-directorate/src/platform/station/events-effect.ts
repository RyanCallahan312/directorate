import { createEffectEventStreamLogic } from "@xstate/effect";
import { Deferred, Effect, Fiber, Option, Pull, Stream } from "effect";
import type { Scope } from "effect";

import { StationTap } from "./duties.ts";
import type { HostEvent } from "./protocol.ts";
import { StreamItems } from "./stream-items.ts";

const openHostPull = Effect.gen(function* openHostPull() {
  const duties = yield* StationTap;

  return yield* Stream.toPull(
    duties.subscribe.pipe(
      Stream.tapCause((cause) =>
        Effect.logWarning(
          "[directorate] the host's event stream failed; subscribing again in 5 seconds",
          cause
        )
      )
    )
  );
});

const gatherChunk = <A, E>(
  readChunk: Effect.Effect<A, E>,
  scope: Scope.Scope
) =>
  Effect.gen(function* openChunk() {
    let first = Option.some(
      yield* readChunk.pipe(Effect.forkIn(scope, { startImmediately: true }))
    );

    const read = Effect.suspend(() => {
      const pending = first;
      first = Option.none();

      return Option.isSome(pending) ? Fiber.join(pending.value) : readChunk;
    });

    return { read };
  });

const tap = Effect.gen(function* tap() {
  const items = yield* StreamItems;
  const scope = yield* Effect.scope;
  const pull = yield* openHostPull;

  const { read } = yield* gatherChunk(
    pull.pipe(Pull.catchDone(() => Effect.undefined)),
    scope
  );

  const { gate: openedGate, item: opened } = yield* items.enqueue(
    Option.none()
  );

  let gate = openedGate;
  let buffered: readonly HostEvent[] = [];

  const next = Effect.gen(function* next() {
    yield* Deferred.await(gate);

    if (buffered.length === 0) {
      const chunk = yield* read;

      if (chunk === undefined) {
        return;
      }

      buffered = chunk;
    }

    const [event, ...rest] = buffered;
    buffered = rest;

    if (event === undefined) {
      return;
    }

    const { gate: queuedGate, item } = yield* items.enqueue(Option.some(event));
    gate = queuedGate;

    return [{ item, type: "ITEM" as const }, undefined] as const;
  });

  return Stream.make({ item: opened, type: "SUBSCRIBED" as const }).pipe(
    Stream.concat(Stream.unfold(undefined, () => next))
  );
});

export const eventsLogic = createEffectEventStreamLogic(Stream.unwrap(tap));
