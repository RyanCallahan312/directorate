import { test } from "bun:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";

// Use the same entrypoint filter and inherited pipes as the real overlap worker.
test("live cross-copy reload", async () => {
  assert.equal(tmpdir(), process.cwd());
  assert.equal(process.env["HOME"], process.cwd());

  // Stay alive on SIGTERM so the worker can reap its own descendant before exiting.
  let terminating = false;

  const observeTermination = () => {
    terminating = true;
  };

  process.on("SIGTERM", observeTermination);

  try {
    const child = spawn(
      process.execPath,
      [
        "-e",
        `const { renameSync, writeFileSync } = require("node:fs");
process.stdout.write("stuck stdout\\n");
process.stderr.write("stuck stderr\\n");
// Give failed regressions a finite fallback even if nothing signals the descendant.
setTimeout(() => { process.exitCode = 1; }, 8000);
writeFileSync("starting", process.ppid + " " + process.pid);
renameSync("starting", "ready");`,
      ],
      { stdio: "inherit" }
    );

    const [code, signal] = await once(child, "exit");

    assert.equal(terminating, true);
    assert.equal(code, null);
    assert.equal(signal, "SIGTERM");
  } finally {
    process.removeListener("SIGTERM", observeTermination);
  }
});
