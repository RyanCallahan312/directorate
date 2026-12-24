import { Context, Deferred, Effect, Layer, Option, Ref } from "effect";

import type { HostEvent } from "#platform/station/protocol.ts";

const makeItem = (item: number, event: Option.Option<HostEvent>) => ({
  event,
  gate: Deferred.makeUnsafe<true>(),
  item,
});

const make = Effect.gen(function* makeStreamItems() {
  const current = yield* Ref.make(Option.none<ReturnType<typeof makeItem>>());
  const sequence = yield* Ref.make(0);

  const find = (item: number) =>
    Ref.get(current).pipe(
      Effect.map(Option.filter((pending) => pending.item === item))
    );

  return {
    enqueue: (event: Option.Option<HostEvent>) =>
      Ref.updateAndGet(sequence, (previous) => previous + 1).pipe(
        Effect.map((item) => makeItem(item, event)),
        Effect.tap((pending) => Ref.set(current, Option.some(pending)))
      ),
    eventAt: (item: number) =>
      find(item).pipe(Effect.map(Option.flatMap((pending) => pending.event))),
    settle: (item: number) =>
      Ref.modify(current, (pending) =>
        Option.exists(pending, (entry) => entry.item === item)
          ? [pending, Option.none()]
          : [Option.none<ReturnType<typeof makeItem>>(), pending]
      ).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.void,
            onSome: ({ gate }) => Deferred.succeed(gate, true),
          })
        ),
        Effect.asVoid,
        Effect.uninterruptible
      ),
  };
});

export class StreamItems extends Context.Service<
  StreamItems,
  Effect.Success<typeof make>
>()("directorate/StreamItems") {
  static readonly make = make;
  static readonly layer = Layer.effect(this, this.make);
}
