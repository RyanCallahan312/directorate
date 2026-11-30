import assert from "node:assert/strict";
import { test } from "node:test";

import { Arbitrary, Deferred, Effect, Exit, Schema, Scope } from "effect";

import { closeClaimedWriter } from "../src/platform/pump/release.ts";
import { check } from "./property.ts";

const before = (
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

const StopCase = Schema.Struct({
  failure: Schema.Literals(["none", "close", "release", "announce", "forget"]),
  initial: Schema.Array(Schema.Finite),
  released: Schema.Boolean,
});

const trace = (stop: typeof closeClaimedWriter, args: typeof StopCase.Type) =>
  Effect.gen(function* stopTrace() {
    const steps = [...args.initial];
    const stopped = yield* Deferred.make<true>();
    const scope = yield* Scope.make();

    const mark = (name: typeof StopCase.Type.failure, index: number) => {
      steps.push(index);

      if (args.failure === name) {
        throw new Error(name);
      }
    };

    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => mark("close", 1))
    );

    const exit = yield* Effect.exit(
      stop(
        scope,
        Effect.sync(() => mark("release", 2)).pipe(Effect.as(args.released)),
        Effect.sync(() => mark("announce", 3)),
        () => mark("forget", 4),
        stopped
      )
    );

    return {
      failed: Exit.isFailure(exit),
      signaled: yield* Deferred.isDone(stopped),
      steps,
    };
  });

test("closing the claimed writer preserves stop effects over 10,000 fault schedules", () =>
  Effect.runPromise(
    check(
      Arbitrary.schema(StopCase),
      (args) =>
        Effect.gen(function* compareStops() {
          assert.deepEqual(
            yield* trace(closeClaimedWriter, args),
            yield* trace(before, args)
          );

          return true;
        }),
      { runs: 10_000, seed: 0x61_4b }
    ).pipe(Effect.asVoid)
  ));
