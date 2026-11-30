import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { registerWireSuite } from "./suite.ts";

const [candidate, bindings] = process.argv.slice(2);

assert.ok(
  candidate,
  "usage: node test/wire/admission.ts <candidate package root> [candidate bindings file]"
);

const packageRoot = path.resolve(candidate);

registerWireSuite(
  bindings === undefined
    ? { packageRoot }
    : { bindings: pathToFileURL(path.resolve(bindings)), packageRoot }
);
