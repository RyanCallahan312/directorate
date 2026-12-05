import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Effect, Layer } from "effect";
import { ChildProcess } from "effect/process";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

import { openReview } from "../src/seal/seal.ts";
import { prepareFreshCapture } from "../src/workflow/review/lifecycle/capture.ts";
import { prepareRecheckCapture } from "../src/workflow/review/lifecycle/recheck.ts";

/**
 * A new review sealed and committed outside any Review actor, as the actor's `capturing` does: the seal. Tests that
 * exercise capture itself need no actor.
 */
export const createSeal = (...args: Parameters<typeof prepareFreshCapture>) =>
  prepareFreshCapture(...args).pipe(
    Effect.flatMap(({ attempt, id }) => openReview(id, attempt)),
    Effect.map(({ out }) => out)
  );

/** A re-check sealed and committed outside any Review actor: what the Liaison is told about it, with its seal. */
export const recheckSeal = (
  ...args: Parameters<typeof prepareRecheckCapture>
) =>
  prepareRecheckCapture(...args).pipe(
    Effect.flatMap(({ attempt, id }) => openReview(id, attempt)),
    Effect.map(({ out }) => out)
  );

/** Replace one external CLI with a Node script, keeping native process spawning and argv. */
export const commandFixture = (name: string, script: string) =>
  Layer.effect(
    ChildProcessSpawner,
    ChildProcessSpawner.pipe(
      Effect.map((native) => ({
        ...native,
        spawn: (request: ChildProcess.Command) =>
          native.spawn(
            ChildProcess.isStandardCommand(request) && request.command === name
              ? ChildProcess.make(
                  process.execPath,
                  ["-e", script, "--", ...request.args],
                  request.options
                )
              : request
          ),
      }))
    )
  ).pipe(
    Layer.provide(
      NodeChildProcessSpawner.layer.pipe(
        Layer.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer))
      )
    )
  );
