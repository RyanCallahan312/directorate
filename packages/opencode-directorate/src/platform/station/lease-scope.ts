import { Context, Effect, Exit, Option, Ref, Scope } from "effect";

export const leaseScopeUnder = (afterDrain: Scope.Scope) =>
  Effect.gen(function* leaseScope() {
    const held = yield* Ref.make(Option.none<Scope.Closeable>());

    return {
      open: Scope.fork(afterDrain, "sequential"),
      retain: (scope: Scope.Closeable) => Ref.set(held, Option.some(scope)),
      surrender: Ref.getAndSet(held, Option.none()),
    };
  });

export const closeLeaseScope = (scope: Scope.Closeable) =>
  Scope.close(scope, Exit.void);

export class HeldLeaseScope extends Context.Service<
  HeldLeaseScope,
  Effect.Success<ReturnType<typeof leaseScopeUnder>>
>()("directorate/HeldLeaseScope") {}
