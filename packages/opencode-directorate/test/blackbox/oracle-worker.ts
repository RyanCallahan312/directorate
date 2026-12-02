import { inspect } from "node:util";
import { parentPort, workerData } from "node:worker_threads";

import { runScript } from "./host.ts";
import type { Script } from "./script.ts";

const [entry] = process.argv.slice(2);

if (entry === undefined || parentPort === null) {
  throw new Error("Expected an oracle worker with a plugin entry");
}

const script: Script = workerData;

try {
  parentPort.postMessage(await runScript(new URL(entry), script), []);
} catch (error) {
  // Worker error transport drops Effect's custom inspector and its evidence.
  throw new Error(inspect(error), { cause: error });
}
