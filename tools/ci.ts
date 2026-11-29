import { spawnSync } from "node:child_process";

const started = performance.now();
const stress = process.argv.includes("--stress");
const label = stress ? "ci:stress" : "ci";

// Keep local experiments and runner flags out of install hooks and all test children.
delete process.env.NODE_OPTIONS;

delete process.env.SHIP_HANDOFF_REPLAY;

delete process.env.SHIP_HANDOFF_RUNS;

delete process.env.SHIP_HANDOFF_SEED;

try {
  // The bootstrap cannot import Effect until the frozen install makes it available.
  const install = spawnSync("bun", ["install", "--frozen-lockfile"], {
    cwd: new URL("../", import.meta.url),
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
    const { run } =
      await import("../packages/opencode-directorate/test/ci/run.ts");

    process.exitCode = await run(stress);
  }
} finally {
  console.log(
    `${label} total: ${((performance.now() - started) / 1000).toFixed(2)} s`
  );
}
