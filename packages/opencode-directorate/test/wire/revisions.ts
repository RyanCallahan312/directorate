import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Effect, FileSystem, Schedule } from "effect";

import { releasePin } from "../release-pin.ts";
import { historicalWireInputs } from "./cases.ts";
import { readLines } from "./lines.ts";
import { decodeReply } from "./protocol.ts";
import type { Request, Responses } from "./protocol.ts";
import {
  extractRevision,
  installRevision,
  resolveBunCache,
  resolveRevision,
} from "./revision.ts";

const join = nodePath.join.bind(nodePath);

const packageRoot = nodePath.resolve(import.meta.dirname, "../..");
const repoRoot = nodePath.resolve(import.meta.dirname, "../../../..");

// The older revision is resolved against this frozen adapter, never the candidate's TypeScript graph.
const releaseBindings = new URL("release-bindings.ts.txt", import.meta.url);

const adapterFiles = [
  "worker.ts",
  "codecs.ts",
  "export.ts",
  "generated.ts",
  "lease.ts",
  "lines.ts",
  "pair.ts",
  "protocol.ts",
];

export type Worker = <R extends Request>(
  request: R
) => Promise<Responses[R["op"]]>;

const withSpawnedWorker = async <T>(
  root: string,
  entry: string,
  signal: AbortSignal,
  use: (worker: Worker) => Promise<T>
): Promise<T> => {
  signal.throwIfAborted();

  const controller = new AbortController();

  const child = Bun.spawn([process.execPath, entry], {
    cwd: root,
    signal: AbortSignal.any([signal, controller.signal]),
    stderr: "pipe",
    stdin: "pipe",
    stdout: "pipe",
  });

  const stderrPromise = new Response(child.stderr).text();
  const iterator = readLines(child.stdout)[Symbol.asyncIterator]();

  const worker: Worker = async <R extends Request>(request: R) => {
    await child.stdin.write(`${JSON.stringify(request)}\n`);
    await child.stdin.flush();
    const next = await iterator.next();

    if (next.done === true) {
      const [code, stderr] = await Promise.all([child.exited, stderrPromise]);
      assert.fail(
        `${request.op} worker in ${root} closed early (code=${code}, signal=${child.signalCode}): ${stderr}`
      );
    }

    const reply = decodeReply<R["op"]>(request.op, next.value);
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
    if (!succeeded) {
      controller.abort();
    }

    const [code, stderr] = await Promise.all([
      child.exited,
      stderrPromise,
      child.stdin.end(),
      iterator.return?.(),
    ]);

    if (succeeded) {
      assert.equal(code, 0, `worker in ${root}: ${stderr}`);
      assert.equal(stderr, "", `worker in ${root} must not print diagnostics`);
    }
  }
};

const withReleaseWorker = async <T>(
  root: string,
  signal: AbortSignal,
  use: (worker: Worker) => Promise<T>
) => {
  const adapter = mkdtempSync(join(root, "test", ".wire-"));

  try {
    for (const file of adapterFiles) {
      copyFileSync(new URL(file, import.meta.url), join(adapter, file));
    }

    copyFileSync(releaseBindings, join(adapter, "bindings.ts"));

    return await withSpawnedWorker(
      root,
      join(adapter, "worker.ts"),
      signal,
      use
    );
  } finally {
    rmSync(adapter, { force: true, recursive: true });
  }
};

const checkHistoricalInputs = (previous: string) => {
  const local = join(packageRoot, "test", "stored");
  const reference = join(previous, "test", "stored");

  for (const name of historicalWireInputs) {
    assert.deepEqual(
      readFileSync(join(local, name)),
      readFileSync(join(reference, name)),
      `historical wire input is frozen: ${name}`
    );
  }
};

const packageSubpath = "packages/opencode-directorate";

/**
 * Materializes an immutable historical commit once into `$TMPDIR/directorate-wire-cache/<commit>` with its own frozen
 * `bun install --frozen-lockfile`, avoiding repeated worktree + install overhead across test runs.
 */
const ensureCachedRevision = async (ref: string, signal?: AbortSignal) => {
  const commit = await resolveRevision(repoRoot, ref, signal);

  const cacheRoot = join(tmpdir(), "directorate-wire-cache");
  mkdirSync(cacheRoot, { recursive: true });

  const target = join(cacheRoot, commit);
  const ready = join(target, ".ready");
  const effectManifest = join(target, "node_modules", "effect", "package.json");

  if (existsSync(ready) && existsSync(effectManifest)) {
    return join(target, packageSubpath);
  }

  if (process.platform === "win32") {
    // Bun's Windows installer writes absolute NTFS junctions under node_modules,
    // which break if the directory is renamed after install. Serialize creation
    // directly at `target` with an atomic lock directory.
    const lock = join(cacheRoot, `.lock-${commit}`);

    const outcome = await Effect.runPromise(
      Effect.gen(function* acquireWinCacheLock() {
        const fs = yield* FileSystem.FileSystem;

        if ((yield* fs.exists(ready)) && (yield* fs.exists(effectManifest))) {
          return "ready" as const;
        }

        return yield* fs.makeDirectory(lock).pipe(
          Effect.as("locked" as const),
          Effect.orElseSucceed(() => "busy" as const)
        );
      }).pipe(
        Effect.repeat({
          schedule: Schedule.spaced("100 millis"),
          until: (status) => status !== "busy",
        }),
        Effect.provide(NodeFileSystem.layer)
      ),
      signal === undefined ? undefined : { signal }
    );

    if (outcome === "ready") {
      return join(target, packageSubpath);
    }

    const staging = mkdtempSync(join(cacheRoot, `.staging-${commit}-`));
    const archive = join(staging, "tree.tar");
    const home = join(staging, "home");
    mkdirSync(home);

    try {
      if (existsSync(ready) && existsSync(effectManifest)) {
        return join(target, packageSubpath);
      }

      if (existsSync(target)) {
        rmSync(target, { force: true, recursive: true });
      }

      mkdirSync(target, { recursive: true });
      await extractRevision(repoRoot, commit, archive, target, signal);

      const cache =
        process.env["BUN_INSTALL_CACHE_DIR"] ?? resolveBunCache(repoRoot);

      await installRevision(
        target,
        {
          BUN_INSTALL_CACHE_DIR: cache,
          HOME: home,
          NO_COLOR: "1",
          PATH: process.env["PATH"],
          TMPDIR: staging,
        },
        false,
        signal
      );

      writeFileSync(ready, `${commit}\n`);
    } catch (error) {
      rmSync(target, { force: true, recursive: true });
      throw error;
    } finally {
      rmSync(staging, { force: true, recursive: true });
      rmSync(lock, { force: true, recursive: true });
    }

    return join(target, packageSubpath);
  }

  if (existsSync(target)) {
    rmSync(target, { force: true, recursive: true });
  }

  const staging = mkdtempSync(join(cacheRoot, `.staging-${commit}-`));
  const archive = join(staging, "tree.tar");
  const checkout = join(staging, "checkout");
  const home = join(staging, "home");

  mkdirSync(checkout);
  mkdirSync(home);

  try {
    await extractRevision(repoRoot, commit, archive, checkout, signal);

    const cache =
      process.env["BUN_INSTALL_CACHE_DIR"] ?? resolveBunCache(repoRoot);

    await installRevision(
      checkout,
      {
        BUN_INSTALL_CACHE_DIR: cache,
        HOME: home,
        NO_COLOR: "1",
        PATH: process.env["PATH"],
        TMPDIR: staging,
      },
      false,
      signal
    );

    writeFileSync(join(checkout, ".ready"), `${commit}\n`);

    try {
      renameSync(checkout, target);
    } catch {
      if (!existsSync(ready)) {
        throw new Error(`failed to publish cached revision ${commit}`);
      }
    }
  } finally {
    rmSync(staging, { force: true, recursive: true });
  }

  return join(target, packageSubpath);
};

const withPinnedWorker = async <T>(
  signal: AbortSignal,
  use: (previous: Worker) => Promise<T>
) => {
  const previousPackageRoot = await ensureCachedRevision(
    releasePin.ref,
    signal
  );

  checkHistoricalInputs(previousPackageRoot);

  return await withReleaseWorker(previousPackageRoot, signal, use);
};

const withCandidateWorker = async <T>(
  signal: AbortSignal,
  use: (candidate: Worker) => Promise<T>
) =>
  await withSpawnedWorker(
    packageRoot,
    join(import.meta.dirname, "worker.ts"),
    signal,
    use
  );

export const withWireRevisions = async (
  signal: AbortSignal,
  use: (previous: Worker, candidate: Worker) => Promise<void>
) => {
  await withPinnedWorker(signal, async (previous) => {
    await withCandidateWorker(signal, async (candidate) => {
      await use(previous, candidate);
    });
  });
};

export const withRestartedWireRevisions = async <T>(
  signal: AbortSignal,
  write: (previous: Worker) => Promise<T>,
  read: (candidate: Worker, written: T) => Promise<void>
) => {
  const written = await withPinnedWorker(signal, write);
  await withCandidateWorker(signal, async (candidate) => {
    await read(candidate, written);
  });
};
