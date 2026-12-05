import { Cause, Effect, Exit, Fiber, FiberSet, Scope } from "effect";

export const postedWorkIn = (root: Scope.Scope) =>
  Effect.gen(function* postedWork() {
    const fibers = yield* FiberSet.make().pipe(Scope.provide(root));

    const own = <A, E>(effect: Effect.Effect<A, E>) =>
      FiberSet.run(fibers, effect).pipe(
        Effect.map((fiber) => ({ afterHandled: Fiber.join(fiber) }))
      );

    return { awaitCallbacks: FiberSet.awaitEmpty(fibers), own };
  });

export const withPostCallback = <A, E>(
  command: Effect.Effect<A, E>,
  onOutcome: (exit: Exit.Exit<A, E>) => Effect.Effect<void>
) =>
  command.pipe(
    Effect.onExit((exit) => {
      const callback = onOutcome(exit);

      return Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)
        ? callback
        : Effect.interruptible(callback);
    })
  );
