import { once } from "node:events";
import { createInterface } from "node:readline";

import { runScript } from "./host.ts";
import { decodeRunRequest } from "./script.ts";
import type { RawTrace, TraceValue } from "./trace.ts";

declare global {
  interface JSON {
    readonly rawJSON: (text: string) => { readonly rawJSON: string };
  }
}

type ChildRow =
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

const lines = createInterface({ crlfDelay: Infinity, input: process.stdin });

let count = 0;

await write({ op: "hello", pid: process.pid, version: 1 });

for await (const line of lines) {
  const request = decodeRunRequest(JSON.parse(line));

  if (request.seq !== count) {
    throw new Error(`Expected request ${count}, got ${request.seq}`);
  }

  const trace = await runScript(entry, request.script);

  await write({
    op: "result",
    scriptHash: request.scriptHash,
    seq: request.seq,
    trace,
  });
  count += 1;
}

await write({ count, op: "done" });
