import { Effect, Cause, Predicate } from "effect";

// OpenCode exposes an unknown failure channel. Keep structured host failures intact for assertions.
export const testFailure = (cause: unknown) =>
  Predicate.isObject(cause) || Predicate.isString(cause)
    ? cause
    : new Cause.UnknownError(cause);

export const hostResult = <I, A, E, R>(
  task: (input: I) => Effect.Effect<A, E, R>,
  input: I
) => Effect.mapError(task(input), testFailure);
