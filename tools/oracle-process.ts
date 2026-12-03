import { spawn } from "node:child_process";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { oracleLines, receiveBatch } from "./oracle-protocol.ts";

interface BatchOptions {
  readonly cwd: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly input: readonly string[];
  readonly hashes: readonly string[];
  readonly signal: AbortSignal;
}

export const startBatch = ({
  args,
  cwd,
  env,
  hashes,
  input,
  signal,
}: BatchOptions) => {
  signal.throwIfAborted();

  const child = spawn(process.execPath, args, {
    cwd,
    detached: true,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const { pid } = child;
  const closed = Promise.withResolvers<Error | undefined>();

  // Node drains child stdout on exit. Attach a bounded pipe before that drain,
  // so the peer can finish its predecessor before this side is read.
  const stdout = new PassThrough({ highWaterMark: 64 * 1024 });

  const piped = (async () => {
    try {
      await pipeline(child.stdout, stdout);
    } catch (error) {
      return new Error(`Could not receive stdout from oracle child ${pid}`, {
        cause: error,
      });
    }

    return null;
  })();

  let stderr = "";
  let problem: Error | undefined;

  const stop = () => {
    if (pid !== undefined) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch (error) {
        if (!(
          error instanceof Error &&
          "code" in error &&
          error.code === "ESRCH"
        )) {
          problem = new Error(`Could not stop oracle child ${pid}`, {
            cause: error,
          });
        }
      }
    }

    // Close an unread pipe even if its result iterator is paused at a yield.
    stdout.destroy();
  };

  child.stderr.setEncoding("utf-8").on("data", (chunk: string) => {
    stderr += chunk;

    if (stderr.length > 16 * 1024 * 1024) {
      problem = new Error(
        `Oracle child ${pid} exceeded the 16 MiB stderr limit`
      );
      stop();
    }
  });
  child.once("error", (error) => {
    problem = error;
  });
  child.once("close", (code, termination) => {
    signal.removeEventListener("abort", stop);
    closed.resolve(
      problem ??
        (code !== 0 || stderr !== ""
          ? new Error(
              `Oracle child ${pid} exited ${termination ?? code}${stderr ? `:\n${stderr}` : ""}`
            )
          : undefined)
    );
  });
  signal.addEventListener("abort", stop, { once: true });

  if (signal.aborted) {
    stop();
  }

  const written = (async () => {
    try {
      await pipeline(Readable.from(input), child.stdin);
    } catch (error) {
      return new Error(`Could not send requests to oracle child ${pid}`, {
        cause: error,
      });
    }

    return null;
  })();

  const read = async function* read() {
    if (pid === undefined) {
      throw (await closed.promise) ?? new Error("Failed to start oracle child");
    }

    const batch = receiveBatch(pid, hashes);

    try {
      for await (const line of oracleLines(stdout.setEncoding("utf-8"))) {
        const result = batch.receive(line);

        if (result !== undefined) {
          yield { ...result, raw: line };
        }
      }
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    }

    const [exitError, writeError, pipeError] = await Promise.all([
      closed.promise,
      written,
      piped,
    ]);

    signal.throwIfAborted();

    if (exitError ?? writeError ?? pipeError) {
      throw exitError ?? writeError ?? pipeError;
    }

    batch.finish();
  };

  return { closed: closed.promise, pid, rows: read() };
};
