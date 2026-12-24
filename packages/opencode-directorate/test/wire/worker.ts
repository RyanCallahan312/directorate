import { readWrite } from "./codecs.ts";
import { exportArchive } from "./export.ts";
import { readLeases, writeLeases } from "./lease.ts";
import { readLines } from "./lines.ts";
import { readPair, reopenPair, writePair } from "./pair.ts";
import { decodeRequest } from "./protocol.ts";
import type { Request } from "./protocol.ts";

const run = async (request: Request) => {
  switch (request.op) {
    case "archive":
    case "archive-existing": {
      return await exportArchive(request);
    }

    case "lease-read": {
      return await readLeases(request.root, request.texts);
    }

    case "lease-write": {
      return await writeLeases(request.root, request.tokens);
    }

    case "pair-read": {
      return await Promise.all(request.pairs.map(readPair));
    }

    case "pair-reopen": {
      return await Promise.all(request.pairs.map(reopenPair));
    }

    case "pair-write": {
      return await Promise.all(request.pairs.map(writePair));
    }

    case "wire": {
      return await readWrite(request);
    }

    default: {
      throw new Error("Unknown wire operation");
    }
  }
};

for await (const line of readLines(Bun.stdin.stream())) {
  if (line.length === 0) {
    continue;
  }

  const request = decodeRequest(line);

  process.stdout.write(
    `${JSON.stringify({ pid: process.pid, result: await run(request) })}\n`
  );
}
