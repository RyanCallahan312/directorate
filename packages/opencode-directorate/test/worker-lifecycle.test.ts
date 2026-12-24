import { test } from "bun:test";
import assert from "node:assert/strict";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  Data,
  Deferred,
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Schedule,
} from "effect";

import { runWorker, withWorkerRoot } from "./overlap/worker.ts";
import { spawnOwned } from "./process.ts";
import { withRevision } from "./wire/revision.ts";

class OverlapError extends Data.TaggedError("OverlapError")<{
  readonly cause: unknown;
}> {}

const paths = Effect.runSync(Path.Path.pipe(Effect.provide(NodePath.layer)));
const repoRoot = paths.resolve(import.meta.dirname, "../../..");
const candidatePackageRoot = paths.resolve(import.meta.dirname, "..");

const stuckWorker = Bun.fileURLToPath(
  new URL("overlap/stuck-worker.ts", import.meta.url)
);

const notFound = Predicate.isTagged("NotFound");

const ready = (root: string) =>
  FileSystem.FileSystem.use((files) =>
    files.readFileString(paths.join(root, "ready")).pipe(
      Effect.retry({
        schedule: Schedule.spaced(10),
        while: ({ reason }) => notFound(reason),
      }),
      Effect.timeout("3 seconds")
    )
  );

const stat = (location: string) =>
  FileSystem.FileSystem.use((files) => files.stat(location)).pipe(
    Effect.provide(NodeFileSystem.layer)
  );

const abortTestTimeout = 15_000;

test.skipIf(process.platform === "win32")(
  "owned children report readiness and drain both pipes through cooperative shutdown",
  async () => {
    const started = await Effect.runPromise(Deferred.make<string>());

    const child = spawnOwned(
      [
        process.execPath,
        "-e",
        `
process.on("SIGTERM", async () => {
  await Promise.all([
    Bun.write(Bun.stdout, "o".repeat(128 * 1024)),
    Bun.write(Bun.stderr, "e".repeat(128 * 1024)),
  ]);
  process.exit(0);
});
process.send("ready");
setInterval(() => {}, 1000);
`,
      ],
      {
        ipc: (message) => {
          Deferred.doneUnsafe(started, Effect.succeed(String(message)));
        },
      }
    );

    try {
      const milestone = await Effect.runPromise(
        Effect.raceFirst(
          Deferred.await(started),
          child.exitedBefore("readiness")
        ).pipe(Effect.timeout("3 seconds"))
      );

      assert.equal(milestone, "ready");
      assert.equal(process.kill(child.pid, 0), true);
      const closing = child.close();
      assert.equal(child.close(), closing);
      const { exitCode, signalCode, stdout, stderr } = await closing;
      assert.equal(exitCode, 0);
      assert.equal(signalCode, null);
      assert.equal(stdout.length, 128 * 1024);
      assert.equal(stderr.length, 128 * 1024);
      assert.match(stdout, /^o+$/u);
      assert.match(stderr, /^e+$/u);
      assert.throws(() => process.kill(child.pid, 0), { code: "ESRCH" });
    } finally {
      await child.close();
    }
  }
);

test("owned child startup reports the early status and output", async () => {
  const child = spawnOwned([
    process.execPath,
    "-e",
    'console.error("startup failed"); process.exit(17);',
  ]);

  try {
    await assert.rejects(
      Effect.runPromise(
        child.exitedBefore("readiness").pipe(Effect.timeout("3 seconds"))
      ),
      /exited before readiness \(exitCode: 17, signal: null\):\nstartup failed/u
    );
  } finally {
    await child.close();
  }
});

test.skipIf(process.platform === "win32")(
  "owned child teardown escalates when the child ignores its stop request",
  async () => {
    const started = await Effect.runPromise(Deferred.make<string>());

    const child = spawnOwned(
      [
        process.execPath,
        "-e",
        'process.on("SIGTERM", () => {}); process.send("ready"); setInterval(() => {}, 1000);',
      ],
      {
        ipc: (message) => {
          Deferred.doneUnsafe(started, Effect.succeed(String(message)));
        },
      }
    );

    try {
      await Effect.runPromise(
        Effect.raceFirst(
          Deferred.await(started),
          child.exitedBefore("readiness")
        ).pipe(Effect.timeout("3 seconds"))
      );
      const stopped = await child.close();

      assert.equal(stopped.signalCode, "SIGKILL");
      assert.throws(() => process.kill(child.pid, 0), { code: "ESRCH" });
    } finally {
      await child.close();
    }
  },
  10_000
);

test.concurrent(
  "worker abort reaps a stuck worker group before removing its roots and source",
  { timeout: abortTestTimeout },
  async () => {
    const cancellation = new Error("cancel the stalled overlap worker");
    const controller = new AbortController();

    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(abortTestTimeout - 3000),
    ]);

    let workerRoot: string | undefined;
    let source: string | undefined;

    await assert.rejects(
      withRevision(
        {
          candidatePackageRoot,
          mode: "overlap",
          ref: "HEAD",
          repoRoot,
          signal,
        },
        async ({ entry }) => {
          await withWorkerRoot(async (root) => {
            workerRoot = root;
            source = await Effect.runPromise(
              paths.fromFileUrl(new URL(".", entry))
            );
            const entryPath = await Effect.runPromise(paths.fromFileUrl(entry));
            const running = runWorker(root, [stuckWorker], signal);
            const stopped = Promise.allSettled([running]);

            try {
              const record = await Effect.runPromise(
                ready(root).pipe(Effect.provide(NodeFileSystem.layer)),
                { signal }
              );

              const [workerPid, childPid] = record.split(" ").map(Number);

              assert.ok(
                workerPid !== undefined &&
                  workerPid > 0 &&
                  childPid !== undefined &&
                  childPid > 0,
                `invalid worker readiness: ${record}`
              );
              assert.equal(process.kill(workerPid, 0), true);
              assert.equal(process.kill(childPid, 0), true);

              const interrupted = assert.rejects(running, /interrupt/iu);
              controller.abort(cancellation);

              const completion = await Effect.runPromise(
                Effect.tryPromise({
                  catch: (cause) => new OverlapError({ cause }),
                  try: async () => {
                    await interrupted;
                  },
                }).pipe(Effect.timeoutOption(3000))
              );

              assert.equal(
                Option.isSome(completion),
                true,
                "abort did not finish while the descendant was holding the output pipes"
              );

              assert.throws(() => process.kill(workerPid, 0), {
                code: "ESRCH",
              });
              assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });

              const [rootInfo, entryInfo] = await Promise.all([
                Effect.runPromise(stat(root)),
                Effect.runPromise(stat(entryPath)),
              ]);

              assert.equal(rootInfo.type, "Directory");
              assert.equal(entryInfo.type, "File");
            } finally {
              controller.abort();
              await stopped;
            }
          });
        }
      ),
      (error) => error === cancellation
    );

    assert.ok(
      workerRoot !== undefined &&
        workerRoot !== "" &&
        source !== undefined &&
        source !== ""
    );

    const rootFailure = await Effect.runPromise(
      stat(workerRoot).pipe(Effect.flip)
    );

    const sourceFailure = await Effect.runPromise(
      stat(source).pipe(Effect.flip)
    );

    assert.ok(notFound(rootFailure.reason));
    assert.ok(notFound(sourceFailure.reason));
  }
);
