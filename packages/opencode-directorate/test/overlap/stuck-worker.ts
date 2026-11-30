import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  stdio: "inherit",
});

assert.ok(child.pid);

assert.equal(tmpdir(), process.cwd());

assert.equal(process.env.HOME, process.cwd());

process.stdout.write("stuck stdout\n");

process.stderr.write("stuck stderr\n");

writeFileSync("starting", `${process.pid} ${child.pid}`);

renameSync("starting", "ready");
