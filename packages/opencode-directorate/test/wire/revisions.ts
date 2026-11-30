import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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

export type Worker = <R extends Request>(request: R) => Responses[R["op"]];

const workerAt =
  (root: string, entry: string): Worker =>
  (request) => {
    const child = spawnSync(process.execPath, [entry], {
      cwd: root,
      encoding: "utf-8",
      input: JSON.stringify(request),
      maxBuffer: 32 * 1024 * 1024,
      timeout: 20_000,
    });

    assert.ifError(child.error);
    assert.equal(
      child.status,
      0,
      `${request.op} worker in ${root}: ${child.stderr}`
    );
    assert.equal(
      child.stderr,
      "",
      `${request.op} worker must not print diagnostics`
    );

    const reply = JSON.parse(child.stdout);
    assert.ok(
      reply.pid > 0 && reply.pid !== process.pid,
      "adapter must run in a separate process"
    );

    return reply.result;
  };

const withWorker = async <T>(
  root: string,
  bindings: URL,
  side: "candidate" | "release",
  use: (worker: Worker) => Promise<T>
) => {
  if (root === packageRoot && bindings === candidateBindings) {
    return use(
      workerAt(root, fileURLToPath(new URL("worker.ts", import.meta.url)))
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

    return await use(workerAt(root, join(adapter, "worker.ts")));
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
