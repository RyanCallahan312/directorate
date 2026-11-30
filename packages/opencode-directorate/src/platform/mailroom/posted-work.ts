import { Cause, Effect, Exit, Fiber } from "effect";
import type { Scope } from "effect";

export const postedWorkIn = (root: Scope.Scope) => {
  const postedWork = new Set<Fiber.Fiber<unknown, unknown>>();

  const own = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.gen(function* ownPost() {
      const fiber = yield* Effect.forkIn(effect, root);

      postedWork.add(fiber);
      fiber.addObserver(() => postedWork.delete(fiber));

      return { afterHandled: Fiber.join(fiber) };
    });

  const awaitCallbacks = Effect.suspend(() => Fiber.awaitAll([...postedWork]));

  return { awaitCallbacks, own };
};

export const withPostCallback = <A, E>(
  command: Effect.Effect<A, E>,
  onOutcome: (exit: Exit.Exit<A, E>) => Effect.Effect<void>
) => {
  let callbackEntered = false;

  const hear = (exit: Exit.Exit<A, E>) =>
    Effect.suspend(() => {
      callbackEntered = true;

      return onOutcome(exit);
    });

  return command.pipe(
    Effect.exit,
    Effect.tap(hear),
    Effect.onInterrupt((interruptors) =>
      callbackEntered
        ? Effect.void
        : hear(Exit.failCause(Cause.interrupt(...interruptors)))
    )
  );
};
