import { spawn } from "node:child_process";

const [entry = "", ...rest] = process.argv.slice(2);
const bunTestWorker = "Bun" in globalThis && entry.endsWith("run.ts");

// Keep the owned group leader alive until the worker and everyone holding its output pipes have closed them.
const worker = spawn(
  process.execPath,
  bunTestWorker
    ? ["test", "--timeout", "20000", "-t", "live cross-copy reload", entry]
    : [entry, ...rest],
  {
    env: bunTestWorker
      ? { ...process.env, DIRECTORATE_OVERLAP_ARGS: JSON.stringify(rest) }
      : process.env,
    stdio: ["ignore", "pipe", "pipe"],
  }
);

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
