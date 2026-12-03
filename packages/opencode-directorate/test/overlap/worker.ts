import { execFile, spawn } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const supervisor = fileURLToPath(new URL("supervise.ts", import.meta.url));

const signalProcess = (pid: number, signal: "SIGKILL" | 0) => {
  try {
    return process.kill(pid, signal);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") {
      return false;
    }

    throw error;
  }
};

export const workerProcessExists = async (
  pid: number,
  kind: "group" | "process"
) => {
  try {
    return signalProcess(kind === "group" ? -pid : pid, 0);
  } catch (error) {
    if (
      process.platform !== "darwin" ||
      !(error instanceof Error && "code" in error && error.code === "EPERM")
    ) {
      throw error;
    }

    // Darwin may report EPERM for an exiting group. Check membership, including zombies, rather than treating it as gone.
    const field = kind === "group" ? "pgid=" : "pid=";

    const { stdout, stderr } = await promisify(execFile)("/bin/ps", [
      "-axo",
      field,
    ]);

    if (stderr !== "" || stdout.trim() === "") {
      throw new Error(
        `could not inspect overlap worker groups:\n${stdout}${stderr}`,
        { cause: error }
      );
    }

    return stdout.trim().split(/\s+/u).includes(String(pid));
  }
};

const waitForGroup = async (pid: number, attempts = 200): Promise<void> => {
  if (await workerProcessExists(pid, "group")) {
    if (attempts === 0) {
      throw new Error(
        `overlap worker group ${pid} still has processes after close`
      );
    }

    await delay(10);
    await waitForGroup(pid, attempts - 1);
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
  signal: AbortSignal,
  onOutput?: (stdout: string, stderr: string) => void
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

  const child = spawn(process.execPath, [supervisor, ...args], {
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
  let exited = false;
  let killSent = false;

  const abort = () => {
    const { pid } = child;

    // After exit the leader has been reaped; the numeric PID can no longer authorize a group signal.
    if (exited || killSent || pid === undefined) {
      return;
    }

    killSent = true;

    try {
      signalProcess(-pid, "SIGKILL");
    } catch (error) {
      failure = new Error("could not kill the overlap worker's process group", {
        cause: error,
      });
    }
  };

  child.stdout.setEncoding("utf-8").on("data", (chunk: string) => {
    stdout += chunk;
    onOutput?.(stdout, stderr);
  });
  child.stderr.setEncoding("utf-8").on("data", (chunk: string) => {
    stderr += chunk;
    onOutput?.(stdout, stderr);
  });
  child.once("error", (error) => {
    failure = error;
  });
  child.once("exit", () => {
    exited = true;
  });
  // Close, unlike exit, also waits for both output pipes.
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
      try {
        await waitForGroup(pid);
      } catch (error) {
        failure = new Error("could not verify overlap worker shutdown", {
          cause: error,
        });
      }
    }

    const cleanBunSummary =
      "Bun" in globalThis &&
      /^\n(?:[^\n]+run\.ts:\n\(pass\) live cross-copy reload \[[^\]]+\]\n\n)? 1 pass\n 0 fail\nRan 1 test across 1 file\. \[[^\]]+\]\n$/u.test(
        stderr
      );

    if (
      signal.aborted ||
      failure ||
      code !== 0 ||
      (stderr !== "" && !cleanBunSummary)
    ) {
      throw new Error(
        `overlap worker ${signal.aborted ? "aborted" : "failed"} (${termination ?? code})${failure ? `: ${failure.message}` : ""}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        { cause: failure ?? (signal.aborted ? signal.reason : undefined) }
      );
    }

    return cleanBunSummary ? `${stdout}${stderr}` : stdout;
  } finally {
    signal.removeEventListener("abort", abort);
  }
};
