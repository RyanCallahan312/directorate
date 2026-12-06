import { copyFile, cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import workspace from "../../../../package.json" with { type: "json" };
import { releasePin } from "../release-pin.ts";
import { witnessInputs } from "./inputs.ts";

const scratch = await mkdtemp(path.join(tmpdir(), "directorate-host-witness-"));
const fixture = import.meta.dirname;
const directorate = path.resolve(fixture, "../..");

try {
  await Promise.all(
    ["capture.mjs", "probe.ts"].map((name) =>
      copyFile(path.join(fixture, name), path.join(scratch, name))
    )
  );
  await Promise.all(
    ["src", "agents", "skills"].map((name) =>
      cp(path.join(directorate, name), path.join(scratch, name), {
        recursive: true,
      })
    )
  );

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
} finally {
  await rm(scratch, { force: true, recursive: true });
}
