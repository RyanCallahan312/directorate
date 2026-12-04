import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const scratch = await mkdtemp(path.join(tmpdir(), "directorate-host-witness-"));
const fixture = import.meta.dirname;

try {
  await Promise.all(
    ["capture.mjs", "probe.ts"].map((name) =>
      copyFile(path.join(fixture, name), path.join(scratch, name))
    )
  );

  await Bun.write(
    path.join(scratch, "package.json"),
    JSON.stringify({
      dependencies: {
        "@opencode/core": "2.4.4",
        "@opencode/schema": "2.4.4",
        "@opencode/util": "2.4.4",
        effect: "4.1.0",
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
    env: { HOME: scratch },
    stderr: "inherit",
  });

  if (!capture.success) {
    throw new Error("Could not capture the OpenCode tool context");
  }

  await Bun.write(path.join(fixture, "trace.json"), capture.stdout);
} finally {
  await rm(scratch, { force: true, recursive: true });
}
