import assert from "node:assert/strict";
import { test } from "node:test";

import {
  Arbitrary,
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Schema,
  Scope,
} from "effect";

import {
  postedWorkIn,
  withPostCallback,
} from "../src/platform/mailroom/posted-work.ts";
import { check } from "./property.ts";

const oldOwnership = (root: Scope.Scope) => {
  const posting = new Set<Fiber.Fiber<unknown, unknown>>();

  return {
    awaitCallbacks: Effect.suspend(() => Fiber.awaitAll([...posting])),
    own: <A, E>(delivered: Effect.Effect<A, E>) =>
      Effect.gen(function* post() {
        const fiber = yield* Effect.forkIn(delivered, root);
        posting.add(fiber);
        fiber.addObserver(() => posting.delete(fiber));

        return { afterHandled: Fiber.join(fiber) };
      }),
  };
};

const oldCallback = <A, E>(
  command: Effect.Effect<A, E>,
  then: (exit: Exit.Exit<A, E>) => Effect.Effect<void>
) => {
  let heard = false;

  const hear = (exit: Exit.Exit<A, E>) =>
    Effect.suspend(() => {
      heard = true;

      return then(exit);
    });

  return command.pipe(
    Effect.exit,
    Effect.tap(hear),
    Effect.onInterrupt((interruptors) =>
      heard
        ? Effect.void
        : hear(Exit.failCause(Cause.interrupt(...interruptors)))
    )
  );
};

const PostCase = Schema.Struct({
  interrupt: Schema.Literals(["never", "beforeCallback", "duringCallback"]),
  rejected: Schema.Boolean,
  value: Schema.Finite,
});

const outcome = (exit: Exit.Exit<number, number>) =>
  Exit.match(exit, {
    onFailure: (cause) =>
      Cause.hasInterruptsOnly(cause) ? "interrupted" : "rejected",
    onSuccess: (value) => value,
  });

const trace = (
  ownership: typeof postedWorkIn,
  wrap: typeof withPostCallback,
  args: typeof PostCase.Type
) =>
  Effect.gen(function* postTrace() {
    const root = yield* Scope.make();
    const entered = yield* Deferred.make<true>();
    const began = yield* Deferred.make<true>();
    const seen: ReturnType<typeof outcome>[] = [];

    const posted = ownership(root);

    const command = Deferred.succeed(began, true).pipe(
      Effect.andThen(
        args.interrupt === "beforeCallback"
          ? Effect.never
          : Effect.succeed(args.value).pipe(
              Effect.filterOrFail(
                () => !args.rejected,
                () => args.value
              )
            )
      )
    );

    const { afterHandled } = yield* posted.own(
      wrap(command, (exit) =>
        Effect.sync(() => {
          seen.push(outcome(exit));
        }).pipe(
          Effect.andThen(Deferred.succeed(entered, true)),
          Effect.andThen(
            args.interrupt === "duringCallback" ? Effect.never : Effect.void
          )
        )
      ).pipe(Effect.flatten)
    );

    yield* Deferred.await(began);

    if (args.interrupt === "duringCallback") {
      yield* Deferred.await(entered);
    }

    if (args.interrupt === "never") {
      yield* Effect.exit(afterHandled);
    }

    yield* Scope.close(root, Exit.void);
    const result = outcome(yield* Effect.exit(afterHandled));
    yield* posted.awaitCallbacks;

    return { result, seen };
  });

test("posted ownership preserves callback and join outcomes over 10,000 schedules", () =>
  Effect.runPromise(
    check(
      Arbitrary.schema(PostCase),
      (args) =>
        Effect.gen(function* comparePosts() {
          assert.deepEqual(
            yield* trace(postedWorkIn, withPostCallback, args),
            yield* trace(oldOwnership, oldCallback, args)
          );

          return true;
        }),
      { runs: 10_000, seed: 0x93_0a }
    ).pipe(Effect.asVoid)
  ));
