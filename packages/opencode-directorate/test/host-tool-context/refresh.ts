import path from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Schema, Effect, FileSystem, Layer, Path } from "effect";

import workspace from "../../../../package.json" with { type: "json" };
import manifest from "../../package.json" with { type: "json" };
import { isolatedTestEnv } from "../env.ts";
import {
  candidateOpenCode,
  freshRegistryInstall,
  releaseSandbox,
} from "../package-fixtures/fresh-consumer.ts";
import { witnessInputs } from "./inputs.ts";

const fixture = import.meta.dirname;
const directorate = path.resolve(fixture, "../..");
const repo = path.resolve(directorate, "../..");

const captureWitness = async (scratch: string) => {
  const env = isolatedTestEnv(scratch, {
    overrides: {
      DIRECTORATE_SETTINGS: path.join(scratch, "settings.json"),
      DIRECTORATE_STATE_DIR: path.join(scratch, "directorate-state"),
    },
  });

  await freshRegistryInstall(
    scratch,
    {
      dependencies: {
        "@effect/platform-node": workspace.catalog["@effect/platform-node"],
        "@effect/platform-node-shared":
          workspace.catalog["@effect/platform-node-shared"],
        "@opencode/core": candidateOpenCode,
        "@opencode/plugin": candidateOpenCode,
        "@opencode/schema": candidateOpenCode,
        "@opencode/util": candidateOpenCode,
        "@xstate/effect": workspace.catalog["@xstate/effect"],
        effect: workspace.catalog.effect,
        xstate: workspace.catalog.xstate,
      },
      imports: manifest.imports,
      overrides: workspace.overrides,
    },
    env
  );

  const capture = Bun.spawnSync(
    [process.execPath, "--no-install", "./capture.mjs"],
    {
      cwd: scratch,
      env,
      stderr: "inherit",
    }
  );

  if (!capture.success) {
    throw new Error("Could not capture the OpenCode host contract");
  }

  const captured = Schema.decodeSync(
    Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))
  )(capture.stdout.toString());

  const trace = path.join(fixture, "trace.json");

  const formatted = Bun.spawnSync(
    [process.execPath, "run", "oxfmt", "--stdin-filepath", trace],
    {
      cwd: repo,
      stderr: "inherit",
      stdin: Buffer.from(
        `${JSON.stringify({ ...captured, inputs: await witnessInputs() }, null, 2)}\n`
      ),
    }
  );

  if (!formatted.success) {
    throw new Error("Could not format the captured trace");
  }

  await Bun.write(trace, formatted.stdout);
};

await Effect.runPromise(
  Effect.gen(function* refreshWitness() {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const scratch = yield* releaseSandbox(repo);

    yield* Effect.forEach(
      ["capture.mjs", "probe.ts"],
      (name) =>
        fs.copyFile(paths.join(fixture, name), paths.join(scratch, name)),
      { concurrency: "unbounded", discard: true }
    );
    yield* Effect.forEach(
      ["src", "agents", "skills"],
      (name) =>
        fs.copy(paths.join(directorate, name), paths.join(scratch, name)),
      { concurrency: "unbounded", discard: true }
    );
    yield* Effect.promise(async () => {
      await captureWitness(scratch);
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer))
  )
);
