import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const [mode, release] = process.argv.slice(2);

assert.ok(release);

const child = spawn(
  process.execPath,
  [
    "-e",
    `const { existsSync } = require("node:fs");
const timer = setInterval(() => {
  if (existsSync(process.argv[1])) clearInterval(timer);
}, 10);
setTimeout(() => { process.exitCode = 1; clearInterval(timer); }, 8000).unref();`,
    release,
  ],
  {
    stdio: "inherit",
  }
);

assert.ok(child.pid);

assert.equal(tmpdir(), process.cwd());

assert.equal(process.env.HOME, process.cwd());

process.stdout.write("stuck stdout\n");

process.stderr.write("stuck stderr\n");

writeFileSync("starting", `${process.ppid} ${process.pid} ${child.pid}`);

renameSync("starting", "ready");

if (mode === "exit") {
  child.unref();
}
