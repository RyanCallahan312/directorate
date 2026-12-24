import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { resolveBunCache } from "../packages/opencode-directorate/test/wire/bun-cache.ts";

const started = performance.now();
const stress = process.argv.includes("--stress");
const args = process.argv.slice(2);
const releaseSource = args[0] === "--release-source" ? args[1] : undefined;
const label = stress ? "ci:stress" : "ci";
const root = fileURLToPath(new URL("../", import.meta.url));

// Keep local experiments and runner flags out of install hooks and all test children.
delete process.env["NODE_OPTIONS"];

delete process.env["SHIP_HANDOFF_REPLAY"];

delete process.env["SHIP_HANDOFF_RUNS"];

delete process.env["SHIP_HANDOFF_SEED"];

try {
  if (
    args.length !== 0 &&
    !(args.length === 1 && stress) &&
    !(args.length === 2 && Boolean(releaseSource) && !stress)
  ) {
    throw new Error("Usage: bun run ci [--stress | --release-source <sha>]");
  }

  // Pin the caller's Bun cache before the package test runner replaces HOME.
  process.env["BUN_INSTALL_CACHE_DIR"] = resolveBunCache(root);

  // The bootstrap cannot import Effect until the frozen install makes it available.
  const install = spawnSync("bun", ["install", "--frozen-lockfile"], {
    cwd: root,
    stdio: "inherit",
  });

  console.log(
    `\nFrozen install: ${((performance.now() - started) / 1000).toFixed(2)} s`
  );

  if (install.error) {
    console.error(install.error);
  }

  process.exitCode = install.status ?? 1;

  if (process.exitCode === 0) {
    if (releaseSource !== undefined) {
      const { cleanSource } = await import("./prepare-release.ts");

      if ((await cleanSource()) !== releaseSource) {
        throw new Error("CI release source SHA changed before verification");
      }
    }

    const { assertProcessSafety } = await import("./process-safety.ts");
    assertProcessSafety(root);

    const { run } =
      await import("../packages/opencode-directorate/test/ci/run.ts");

    process.exitCode = await run(stress);

    if (process.exitCode === 0 && releaseSource !== undefined) {
      const { cleanSource } = await import("./prepare-release.ts");

      if ((await cleanSource()) !== releaseSource) {
        throw new Error("CI release source SHA changed during verification");
      }
    }
  }
} finally {
  console.log(
    `${label} total: ${((performance.now() - started) / 1000).toFixed(2)} s`
  );
}
