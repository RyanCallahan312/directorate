import { Context, Deferred, Effect, Layer } from "effect";

import type { SessionId } from "../../platform/host-id.ts";

const registerWriteIn = (
  table: Map<SessionId, Set<Deferred.Deferred<true>>>,
  sessionID: SessionId,
  ended: Deferred.Deferred<true>
) => {
  const outstandingWrites =
    table.get(sessionID) ?? new Set<Deferred.Deferred<true>>();

  outstandingWrites.add(ended);
  table.set(sessionID, outstandingWrites);

  return () =>
    Effect.suspend(() => {
      outstandingWrites.delete(ended);

      if (
        outstandingWrites.size === 0 &&
        table.get(sessionID) === outstandingWrites
      ) {
        table.delete(sessionID);
      }

      return Deferred.succeed(ended, true);
    });
};

const make = Effect.sync(() => {
  const outstandingWrites = new Map<SessionId, Set<Deferred.Deferred<true>>>();

  const register = (sessionID: SessionId) =>
    Effect.gen(function* registerWrite() {
      const ended = yield* Deferred.make<true>();

      return registerWriteIn(outstandingWrites, sessionID, ended);
    });

  const landed = (sessionID: SessionId) =>
    Effect.suspend(() =>
      Effect.forEach(
        [...(outstandingWrites.get(sessionID) ?? [])],
        Deferred.await,
        {
          discard: true,
        }
      )
    );

  return { landed, register };
});

export class OutstandingWrites extends Context.Service<
  OutstandingWrites,
  Effect.Success<typeof make>
>()("directorate/OutstandingWrites") {
  static readonly layer = Layer.effect(OutstandingWrites, make);
}
