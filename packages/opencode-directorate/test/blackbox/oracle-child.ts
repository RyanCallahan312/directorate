import { once } from "node:events";
import { createInterface } from "node:readline";
import { Worker } from "node:worker_threads";

import { decodeRunRequest } from "./script.ts";
import type { Script } from "./script.ts";
import type { RawTrace, TraceValue } from "./trace.ts";

declare global {
  interface JSON {
    readonly rawJSON: (text: string) => { readonly rawJSON: string };
  }
}

export type ChildRow =
  | { readonly op: "hello"; readonly pid: number; readonly version: 1 }
  | {
      readonly op: "result";
      readonly seq: number;
      readonly scriptHash: string;
      readonly trace: RawTrace;
    }
  | { readonly op: "done"; readonly count: number };

const write = async (row: ChildRow) => {
  const line = JSON.stringify(row, (_, value: TraceValue) =>
    Object.is(value, -0) ? JSON.rawJSON("-0") : value
  );

  if (!process.stdout.write(`${line}\n`)) {
    await once(process.stdout, "drain");
  }
};

const [entryArgument] = process.argv.slice(2);

if (entryArgument === undefined || !entryArgument.startsWith("file://")) {
  throw new Error("Expected the public plugin entry as a file URL");
}

const entry = new URL(entryArgument);

const runInWorld = (script: Script) => {
  // A fresh realm resets both process-wide JavaScript tables and the module cache.
  // Publish only after it exits, so no work can carry over to the next script.
  const worker = new Worker(new URL("oracle-worker.ts", import.meta.url), {
    argv: [entry.href],
    workerData: script,
  });

  const { promise, reject, resolve } = Promise.withResolvers<RawTrace>();

  let trace: RawTrace | undefined;
  let failure: Error | undefined;

  worker.once("message", (result: RawTrace) => {
    trace = result;
  });
  worker.once("error", (error) => {
    failure = error;
  });
  worker.once("exit", (code) => {
    if (code === 0 && trace !== undefined && failure === undefined) {
      resolve(trace);
    } else {
      reject(
        new Error(`Oracle world exited ${code} without a clean trace`, {
          cause: failure,
        })
      );
    }
  });

  return promise;
};

const lines = createInterface({ crlfDelay: Infinity, input: process.stdin });

let count = 0;

await write({ op: "hello", pid: process.pid, version: 1 });

for await (const line of lines) {
  const request = decodeRunRequest(JSON.parse(line));

  if (request.seq !== count) {
    throw new Error(`Expected request ${count}, got ${request.seq}`);
  }

  const trace = await runInWorld(request.script);

  await write({
    op: "result",
    scriptHash: request.scriptHash,
    seq: request.seq,
    trace,
  });
  count += 1;
}

await write({ count, op: "done" });
