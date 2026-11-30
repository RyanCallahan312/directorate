import { parentPort, workerData } from "node:worker_threads";

import { runScript } from "./host.ts";
import type { Script } from "./script.ts";

const [entry] = process.argv.slice(2);

if (entry === undefined || parentPort === null) {
  throw new Error("Expected an oracle worker with a plugin entry");
}

const script: Script = workerData;

parentPort.postMessage(await runScript(new URL(entry), script), []);
