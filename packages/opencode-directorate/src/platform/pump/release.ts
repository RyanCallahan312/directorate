import { Deferred, Effect, Exit, Scope } from "effect";

export const closeClaimedWriter = (
  resource: Scope.Closeable,
  release: Effect.Effect<boolean>,
  announce: Effect.Effect<void>,
  forget: () => void,
  stopped: Deferred.Deferred<true>
) =>
  Scope.close(resource, Exit.void).pipe(
    Effect.andThen(release),
    Effect.andThen(announce),
    Effect.andThen(Effect.sync(forget)),
    Effect.ensuring(Deferred.succeed(stopped, true)),
    Effect.uninterruptible
  );
