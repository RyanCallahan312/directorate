import assert from "node:assert/strict";
import { test } from "node:test";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Option,
  Scope,
} from "effect";

import { harness, repo } from "../harness.ts";
import { expectWarnings, runPromise } from "../logs.ts";

/** Injects only the disk read under Review.gap, not the same scan run during boot. */
const loadWithGapRead = async (beforeRead: Effect.Effect<void>) => {
  const fs = await runPromise(
    FileSystem.FileSystem.pipe(Effect.provide(NodeFileSystem.layer))
  );

  const files = FileSystem.FileSystem.of({
    ...fs,
    readDirectory: (directory, options) =>
      Effect.gen(function* readDirectory() {
        const span = yield* Effect.option(Effect.currentSpan);

        if (Option.isSome(span) && span.value.name === "Records.openSeals") {
          const { parent } = span.value;

          if (
            Option.isSome(parent) &&
            "name" in parent.value &&
            parent.value.name === "Review.gap"
          ) {
            yield* beforeRead;
          }
        }

        return yield* fs.readDirectory(directory, options);
      }),
  });

  return harness(repo(), undefined, (effect) =>
    runPromise(Effect.provideService(effect, FileSystem.FileSystem, files))
  );
};

const interruptGap = async (cleanup = Effect.void) => {
  const entered = Deferred.makeUnsafe<true>();
  const interrupted = Deferred.makeUnsafe<Exit.Exit<void>>();
  const held = Deferred.makeUnsafe<undefined>();

  const h = await loadWithGapRead(
    Deferred.succeed(entered, true).pipe(
      Effect.andThen(Deferred.await(held)),
      Effect.asVoid,
      Effect.ensuring(cleanup),
      Effect.onExit((exit) => Deferred.succeed(interrupted, exit))
    )
  );

  await runPromise(Deferred.await(entered));
  await runPromise(Scope.close(h.scope, Exit.void));

  return runPromise(Deferred.await(interrupted));
};

test("disposing an activation interrupts its in-flight review gap without a warning", async () => {
  const exit = await interruptGap();
  assert.ok(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
});

test("a defect in the review gap is warned and does not wedge the tap", async () => {
  expectWarnings(
    /could not reconcile after the event stream.*gap read defect/su
  );

  const h = await loadWithGapRead(Effect.die(new Error("gap read defect")));
  await h.deleteSession("not-bound");
});

test("disposing an activation still warns of a defect alongside review gap interruption", async () => {
  expectWarnings(
    /could not reconcile after the event stream.*gap cleanup defect/su
  );

  const exit = await interruptGap(Effect.die(new Error("gap cleanup defect")));
  assert.ok(
    Exit.isFailure(exit) &&
      Cause.hasInterrupts(exit.cause) &&
      Cause.hasDies(exit.cause)
  );
});
