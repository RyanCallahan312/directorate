import assert from "node:assert/strict";
import path from "node:path";

import { Deferred, Effect, Exit, Layer } from "effect";
import { ChildProcess } from "effect/process";
import { ChildProcessSpawner, make } from "effect/process/ChildProcessSpawner";

import { cachedGitSpawnerLayer } from "../cached-git-spawner.ts";
import { harness, orTestEnd, repo, state } from "../harness.ts";
import { runPromise } from "../logs.ts";

const holdableCommands = () => {
  let next: (() => Effect.Effect<void>) | undefined;

  const layer = Layer.effect(
    ChildProcessSpawner,
    ChildProcessSpawner.use((real) =>
      Effect.succeed(
        make((command) => {
          if (
            !next ||
            !ChildProcess.isStandardCommand(command) ||
            command.command !== "git"
          ) {
            return real.spawn(command);
          }

          const hold = next;

          next = undefined;

          return hold().pipe(Effect.andThen(real.spawn(command)));
        })
      )
    )
  ).pipe(Layer.provide(cachedGitSpawnerLayer));

  return {
    holdNextGit: () => {
      assert.equal(next, undefined, "no other Git command is armed");

      const entered = Deferred.makeUnsafe<undefined>();
      const released = Deferred.makeUnsafe<undefined>();

      next = () => {
        Deferred.doneUnsafe(entered, Exit.succeed(undefined));

        return orTestEnd(Deferred.await(released));
      };

      return {
        entered: runPromise(orTestEnd(Deferred.await(entered))),
        release: () => {
          Deferred.doneUnsafe(released, Exit.succeed(undefined));
        },
      };
    },
    layer,
  };
};

export const beginReview = async () => {
  const dir = repo();
  const commands = holdableCommands();

  const h = await harness(
    dir,
    undefined,
    undefined,
    undefined,
    undefined,
    commands.layer
  );

  const opening = await h.call("directorate_seal", {
    mode: "standard",
    target: { kind: "local" },
  });

  const seal = h.sealOf(opening.content);

  return {
    commands,
    dir,
    h,
    seal,
    stored: (name: string) => path.join(state, seal, name),
  };
};
