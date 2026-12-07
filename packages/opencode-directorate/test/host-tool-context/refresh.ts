import path from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Effect, FileSystem, Layer, Path } from "effect";

import workspace from "../../../../package.json" with { type: "json" };
import { releasePin } from "../release-pin.ts";
import * as Scratch from "../scratch.ts";
import { witnessInputs } from "./inputs.ts";

const fixture = import.meta.dirname;
const directorate = path.resolve(fixture, "../..");

const captureWitness = async (scratch: string) => {
  await Bun.write(
    path.join(scratch, "package.json"),
    JSON.stringify({
      dependencies: {
        "@effect/platform-node": workspace.catalog["@effect/platform-node"],
        "@opencode/core": releasePin.opencode,
        "@opencode/plugin": releasePin.opencode,
        "@opencode/schema": releasePin.opencode,
        "@opencode/util": releasePin.opencode,
        "@xstate/effect": workspace.catalog["@xstate/effect"],
        effect: workspace.catalog.effect,
        xstate: workspace.catalog.xstate,
      },
      private: true,
    })
  );

  const install = Bun.spawnSync(
    [
      process.execPath,
      "install",
      "--ignore-scripts",
      "--silent",
      "--registry",
      "https://registry.npmjs.org",
    ],
    { cwd: scratch, stderr: "inherit" }
  );

  if (!install.success) {
    throw new Error("Could not install the pinned OpenCode host");
  }

  const capture = Bun.spawnSync([process.execPath, "./capture.mjs"], {
    cwd: scratch,
    env: {
      DIRECTORATE_SETTINGS: path.join(scratch, "settings.json"),
      DIRECTORATE_STATE_DIR: path.join(scratch, "directorate-state"),
      HOME: scratch,
      PATH: process.env["PATH"],
      XDG_CACHE_HOME: path.join(scratch, ".cache"),
      XDG_CONFIG_HOME: path.join(scratch, ".config"),
      XDG_DATA_HOME: path.join(scratch, ".data"),
      XDG_STATE_HOME: path.join(scratch, ".state"),
    },
    stderr: "inherit",
  });

  if (!capture.success) {
    throw new Error("Could not capture the OpenCode host contract");
  }

  const captured = JSON.parse(capture.stdout.toString());

  const trace = path.join(fixture, "trace.json");

  const formatted = Bun.spawnSync(
    [process.execPath, "run", "oxfmt", "--stdin-filepath", trace],
    {
      cwd: path.resolve(directorate, "../.."),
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
    const scratch = yield* Scratch.makeScratchDir("directorate-host-witness-");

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
    yield* Effect.promise(() => captureWitness(scratch));
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer))
  )
);
