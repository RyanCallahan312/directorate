import { Context, Deferred, Effect, Layer, Option } from "effect";

import type { HostEvent } from "./protocol.ts";

const makeStreamItems = () => {
  const streamItems = new Map<
    number,
    readonly [event: Option.Option<HostEvent>, gate: Deferred.Deferred<true>]
  >();

  let sequence = 0;

  return {
    enqueue: (event: Option.Option<HostEvent>) =>
      Effect.gen(function* enqueue() {
        sequence += 1;

        const gate = yield* Deferred.make<true>();
        streamItems.set(sequence, [event, gate]);

        return { gate, item: sequence };
      }),
    eventAt: (item: number) => streamItems.get(item)?.[0] ?? Option.none(),
    settle: (item: number) =>
      Effect.suspend(() => {
        const found = streamItems.get(item);
        streamItems.delete(item);

        return found
          ? Deferred.succeed(found[1], true).pipe(Effect.asVoid)
          : Effect.void;
      }),
  };
};

export class StreamItems extends Context.Service<
  StreamItems,
  ReturnType<typeof makeStreamItems>
>()("directorate/StreamItems") {
  static readonly layer = Layer.sync(StreamItems, makeStreamItems);
}
