import { createInterface } from "node:readline";

import { readWrite } from "./codecs.ts";
import { exportArchive } from "./export.ts";
import { readLeases, writeLeases } from "./lease.ts";
import { readPair, reopenPair, writePair } from "./pair.ts";
import type { Request } from "./protocol.ts";

const run = (request: Request) => {
  switch (request.op) {
    case "archive":
    case "archive-existing": {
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

    case "pair-reopen": {
      return Promise.all(request.pairs.map(reopenPair));
    }

    case "pair-write": {
      return Promise.all(request.pairs.map(writePair));
    }

    default: {
      return readWrite(request);
    }
  }
};

const lines = createInterface({ crlfDelay: Infinity, input: process.stdin });

for await (const line of lines) {
  if (line.length === 0) {
    continue;
  }

  const request: Request = JSON.parse(line);

  process.stdout.write(
    `${JSON.stringify({ pid: process.pid, result: await run(request) })}\n`
  );
}
