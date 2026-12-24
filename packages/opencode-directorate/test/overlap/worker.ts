import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Effect, Stream } from "effect";
import { ChildProcess } from "effect/process";

import { platform } from "../ci/run.ts";
import * as Scratch from "../scratch.ts";

export const withWorkerRoot = async <A>(use: (root: string) => Promise<A>) =>
  await Effect.runPromise(
    Scratch.makeScratchDir("directorate-overlap-", { realPath: true }).pipe(
      Effect.flatMap((root) => Effect.promise(async () => await use(root))),
      Effect.scoped,
      Effect.provide(NodeFileSystem.layer)
    )
  );

export const runWorker = async (
  root: string,
  args: readonly string[],
  signal: AbortSignal
) => {
  signal.throwIfAborted();

  const [entry = "", ...rest] = args;

  const { code, stderr, stdout } = await Effect.runPromise(
    Effect.gen(function* runOverlapChild() {
      const child = yield* ChildProcess.make(
        process.execPath,
        ["test", "--timeout", "20000", "-t", "live cross-copy reload", entry],
        {
          cwd: root,
          env: {
            DIRECTORATE_OVERLAP_ARGS: JSON.stringify(rest),
            HOME: root,
            OPENCODE_CONFIG_DIR: root,
            TEMP: root,
            TMP: root,
            TMPDIR: root,
            USERPROFILE: root,
            XDG_CACHE_HOME: root,
            XDG_CONFIG_HOME: root,
            XDG_DATA_HOME: root,
            XDG_STATE_HOME: root,
          },
          extendEnv: true,
          forceKillAfter: "1 second",
          stderr: "pipe",
          stdin: "ignore",
          stdout: "pipe",
        }
      );

      const [exitCode, out, err] = yield* Effect.all(
        [
          child.exitCode,
          child.stdout.pipe(Stream.decodeText(), Stream.mkString),
          child.stderr.pipe(Stream.decodeText(), Stream.mkString),
        ],
        { concurrency: 3 }
      );

      return { code: exitCode, stderr: err, stdout: out };
    }).pipe(Effect.scoped, Effect.provide(platform)),
    { signal }
  );

  const cleanBunSummary =
    /^\n(?:[^\n]+run\.ts:\n\(pass\) live cross-copy reload \[[^\]]+\]\n\n)? 1 pass\n 0 fail\nRan 1 test across 1 file\. \[[^\]]+\]\n$/u.test(
      stderr
    );

  if (code !== 0 || (stderr !== "" && !cleanBunSummary)) {
    throw new Error(
      `overlap worker failed (${code})\nstdout:\n${stdout}\nstderr:\n${stderr}`
    );
  }

  return cleanBunSummary ? `${stdout}${stderr}` : stdout;
};
