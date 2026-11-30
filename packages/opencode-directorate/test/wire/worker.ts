import { readFileSync } from "node:fs";

import { readWrite } from "./codecs.ts";
import { exportArchive } from "./export.ts";
import { readLeases, writeLeases } from "./lease.ts";
import { readPair, writePair } from "./pair.ts";
import type { Request } from "./protocol.ts";

const run = (request: Request) => {
  switch (request.op) {
    case "archive": {
      return exportArchive(request);
    }

    case "lease-read": {
      return readLeases(request.root, request.texts);
    }

    case "lease-write": {
      return writeLeases(request.root, request.tokens);
    }

    case "pair-read": {
      return Promise.all(request.pairs.map(readPair));
    }

    case "pair-write": {
      return Promise.all(request.pairs.map(writePair));
    }

    default: {
      return readWrite(request);
    }
  }
};

const request: Request = JSON.parse(readFileSync(0, "utf-8"));

process.stdout.write(
  JSON.stringify({ pid: process.pid, result: await run(request) })
);
