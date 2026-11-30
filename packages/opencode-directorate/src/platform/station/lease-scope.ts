import { Context, Effect, Exit, Option, Scope } from "effect";

export const leaseScopeUnder = (afterDrain: Scope.Scope) => {
  let held = Option.none<Scope.Closeable>();

  return {
    open: Scope.fork(afterDrain, "sequential"),
    retain: (scope: Scope.Closeable) =>
      Effect.sync(() => {
        held = Option.some(scope);
      }),
    surrender: Effect.sync(() => {
      const lease = held;
      held = Option.none();

      return lease;
    }),
  };
};

export const closeLeaseScope = (scope: Scope.Closeable) =>
  Scope.close(scope, Exit.void);

export class HeldLeaseScope extends Context.Service<
  HeldLeaseScope,
  ReturnType<typeof leaseScopeUnder>
>()("directorate/HeldLeaseScope") {}
