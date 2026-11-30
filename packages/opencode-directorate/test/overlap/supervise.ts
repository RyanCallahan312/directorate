import { spawn } from "node:child_process";

// Keep the owned group leader alive until the worker and everyone holding its output pipes have closed them.
const worker = spawn(process.execPath, process.argv.slice(2), {
  stdio: ["ignore", "pipe", "pipe"],
});

worker.stdout.pipe(process.stdout, { end: false });

worker.stderr.pipe(process.stderr, { end: false });

worker.once("error", (error) => {
  process.stderr.write(`could not launch overlap worker: ${error.message}\n`);
});

worker.once("close", (code, signal) => {
  if (signal) {
    process.stderr.write(`overlap test process terminated by ${signal}\n`);
  }

  process.exitCode = code ?? 1;
});
