import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import nodePath from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import type { Request, Responses } from "./protocol.ts";
import { withRevision } from "./revision.ts";

const { join } = nodePath;

const packageRoot = fileURLToPath(new URL("../../", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const candidateBindings = new URL("bindings.ts", import.meta.url);

// The older revision is resolved against this frozen adapter, never the candidate's TypeScript graph.
const releaseBindings = new URL("v0.2.0-bindings.ts.txt", import.meta.url);

export interface Admission {
  readonly packageRoot: string;
  readonly bindings?: URL;
}

const adapterFiles = [
  "worker.ts",
  "codecs.ts",
  "export.ts",
  "generated.ts",
  "lease.ts",
  "pair.ts",
  "protocol.ts",
];

export type Worker = <R extends Request>(
  request: R
) => Promise<Responses[R["op"]]>;

const withSpawnedWorker = async <T>(
  root: string,
  entry: string,
  use: (worker: Worker) => Promise<T>
): Promise<T> => {
  const child = spawn(process.execPath, [entry], {
    cwd: root,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stderr = "";
  child.stderr.setEncoding("utf-8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  const exited = once(child, "close").then(([code, signal]) => ({
    code,
    signal,
  }));

  const lines = createInterface({ crlfDelay: Infinity, input: child.stdout });
  const iterator = lines[Symbol.asyncIterator]();

  const worker: Worker = async (request) => {
    child.stdin.write(`${JSON.stringify(request)}\n`);
    const next = await iterator.next();

    if (next.done) {
      const exit = await exited;
      assert.fail(
        `${request.op} worker in ${root} closed early (code=${exit.code}, signal=${exit.signal}): ${stderr}`
      );
    }

    const reply = JSON.parse(next.value);
    assert.ok(
      reply.pid > 0 && reply.pid !== process.pid,
      "adapter must run in a separate process"
    );

    return reply.result;
  };

  let succeeded = false;

  try {
    const out = await use(worker);
    succeeded = true;

    return out;
  } finally {
    lines.close();
    child.stdin.end();

    if (!succeeded) {
      child.kill("SIGTERM");
    }

    const exit = await exited;

    if (succeeded) {
      assert.equal(exit.code, 0, `worker in ${root}: ${stderr}`);
      assert.equal(stderr, "", `worker in ${root} must not print diagnostics`);
    }
  }
};

const withWorker = async <T>(
  root: string,
  bindings: URL,
  side: "candidate" | "release",
  use: (worker: Worker) => Promise<T>
) => {
  if (root === packageRoot && bindings === candidateBindings) {
    return withSpawnedWorker(
      root,
      fileURLToPath(new URL("worker.ts", import.meta.url)),
      use
    );
  }

  const adapter = mkdtempSync(join(root, "test", ".wire-"));
  const generators = join(root, "test", "arbitraries.ts");
  const generatorParts = join(root, "test", "arbitraries");
  // Only an isolated admission candidate may need the current generator staged beside it.
  const installGenerator = side === "candidate" && !existsSync(generators);
  const installParts = installGenerator && !existsSync(generatorParts);

  try {
    if (installGenerator) {
      copyFileSync(new URL("../arbitraries.ts", import.meta.url), generators);
    }

    if (installParts) {
      mkdirSync(generatorParts);
      copyFileSync(
        new URL("../arbitraries/machines.ts", import.meta.url),
        join(generatorParts, "machines.ts")
      );
    }

    for (const file of adapterFiles) {
      copyFileSync(new URL(file, import.meta.url), join(adapter, file));
    }

    copyFileSync(bindings, join(adapter, "bindings.ts"));

    return await withSpawnedWorker(root, join(adapter, "worker.ts"), use);
  } finally {
    rmSync(adapter, { force: true, recursive: true });

    if (installParts) {
      rmSync(generatorParts, { force: true, recursive: true });
    }

    if (installGenerator) {
      rmSync(generators, { force: true });
    }
  }
};

const checkFrozenFixtures = (previous: string) => {
  const local = join(packageRoot, "test", "stored");
  const reference = join(previous, "test", "stored");
  const names = readdirSync(reference).toSorted();
  assert.deepEqual(
    readdirSync(local).toSorted(),
    names,
    "stored fixture set is frozen"
  );

  for (const name of names) {
    assert.deepEqual(
      readFileSync(join(local, name)),
      readFileSync(join(reference, name)),
      `stored fixture is frozen: ${name}`
    );
  }
};

export const withWireRevisions = async (
  signal: AbortSignal,
  admission: Admission | undefined,
  use: (previous: Worker, candidate: Worker) => Promise<void>
) => {
  await withRevision(
    {
      mode: "installed",
      ref: admission === undefined ? "refs/tags/v0.2.0" : "refs/tags/sem-base",
      repoRoot,
      signal,
    },
    (previous) => {
      checkFrozenFixtures(previous.packageRoot);

      return withWorker(
        previous.packageRoot,
        releaseBindings,
        "release",
        (base) =>
          withWorker(
            admission?.packageRoot ?? packageRoot,
            admission?.bindings ?? candidateBindings,
            "candidate",
            (candidate) => use(base, candidate)
          )
      );
    }
  );
};
