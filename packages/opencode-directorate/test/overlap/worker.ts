import { spawn } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const signalGroup = (pid: number, signal: "SIGKILL" | 0) => {
  try {
    return process.kill(-pid, signal);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") {
      return false;
    }

    throw error;
  }
};

const waitForGroup = async (pid: number): Promise<void> => {
  if (signalGroup(pid, 0)) {
    await delay(10);
    await waitForGroup(pid);
  }
};

export const withWorkerRoot = async <A>(use: (root: string) => Promise<A>) => {
  const root = await mkdtemp(
    path.join(await realpath(tmpdir()), "directorate-overlap-")
  );

  try {
    return await use(root);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
};

export const runWorker = async (
  root: string,
  args: readonly string[],
  signal: AbortSignal
) => {
  signal.throwIfAborted();

  const env = {
    ...process.env,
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
  };

  Reflect.deleteProperty(env, "NODE_TEST_CONTEXT");

  const child = spawn(process.execPath, args, {
    cwd: root,
    detached: true,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const closed = Promise.withResolvers<{
    code: number | null;
    termination: NodeJS.Signals | null;
  }>();

  let stdout = "";
  let stderr = "";
  let failure: Error | undefined;

  const kill = () => {
    if (child.pid !== undefined) {
      signalGroup(child.pid, "SIGKILL");
    }
  };

  const abort = () => {
    try {
      kill();
    } catch (error) {
      failure = new Error("could not kill the overlap worker's process group", {
        cause: error,
      });
    }
  };

  child.stdout.setEncoding("utf-8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf-8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.once("error", (error) => {
    failure = error;
  });
  child.once("close", (code, termination) => {
    closed.resolve({ code, termination });
  });
  signal.addEventListener("abort", abort, { once: true });

  if (signal.aborted) {
    abort();
  }

  try {
    const { code, termination } = await closed.promise;
    const { pid } = child;

    if (pid !== undefined) {
      kill();
      await waitForGroup(pid);
    }

    if (signal.aborted || failure || code !== 0 || stderr !== "") {
      throw new Error(
        `overlap worker ${signal.aborted ? "aborted" : "failed"} (${termination ?? code})\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        { cause: failure ?? (signal.aborted ? signal.reason : undefined) }
      );
    }

    return stdout;
  } finally {
    signal.removeEventListener("abort", abort);
  }
};
