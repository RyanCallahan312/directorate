import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Effect, Layer } from "effect";
import { ChildProcess } from "effect/process";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

import { prepareFreshCapture } from "../src/review/lifecycle/capture.ts";
import { prepareRecheckCapture } from "../src/review/lifecycle/recheck.ts";
import type { Mode } from "../src/review/request.ts";
import { openReview } from "../src/seal/seal.ts";
import { builtInProfile } from "../src/settings/file.ts";

type Unstated<A extends { readonly intent: unknown }> = Omit<A, "intent"> &
  Partial<Pick<A, "intent">>;

/** What a test seals when it states no intent: Stage 0 still runs, with a bar set, as the binding sets one. */
const UNSTATED = { explicitBar: true };

/**
 * A new review sealed and committed outside any Review actor, as the actor's `capturing` does: the seal. Tests that
 * exercise capture itself need no actor.
 */
export const createSeal = (
  input: Omit<
    Unstated<Parameters<typeof prepareFreshCapture>[0]>,
    "profile"
  > & { readonly mode: Mode },
  beforeCapture?: Parameters<typeof prepareFreshCapture>[1]
) =>
  prepareFreshCapture(
    {
      intent: UNSTATED,
      ...input,
      profile: { name: input.mode, ...builtInProfile(input.mode) },
    },
    beforeCapture
  ).pipe(
    Effect.flatMap(({ attempt, id }) => openReview(id, attempt)),
    Effect.map(({ out }) => out)
  );

/** A re-check sealed and committed outside any Review actor: what the Liaison is told about it, with its seal. */
export const recheckSeal = (
  input: Unstated<Parameters<typeof prepareRecheckCapture>[0]>,
  beforeCapture?: Parameters<typeof prepareRecheckCapture>[1]
) =>
  prepareRecheckCapture(
    { intent: { ...UNSTATED, carried: input.prior.brief }, ...input },
    beforeCapture
  ).pipe(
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
