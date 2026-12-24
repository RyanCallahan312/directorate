import { Effect, Option } from "effect";

const once = <A, B extends object>(start: (input: A) => B, fallback: A) => {
  let result: B | undefined;

  return (input: A = fallback) => {
    result ??= start(input);

    return result;
  };
};

interface ProcessOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
}

interface AsyncProcessOptions extends ProcessOptions {
  readonly maxBuffer?: number;
  readonly timeout?: number;
}

interface ProcessResult {
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: unknown;
}

const failure = (
  cmd: readonly string[],
  { exitCode, signalCode, stdout, stderr, error }: ProcessResult,
  reason = "failed"
) =>
  new Error(
    `Command ${JSON.stringify(cmd)} ${reason} (exitCode: ${exitCode}, signal: ${signalCode}):\n${stderr}${stdout}`,
    { cause: error }
  );

const succeeded = ({ exitCode, signalCode }: ProcessResult) =>
  exitCode === 0 && signalCode === null;

export const probeSync = (
  cmd: readonly string[],
  options?: ProcessOptions
): ProcessResult => {
  try {
    const child = Bun.spawnSync([...cmd], {
      ...options,
      // Bun 1.4.5's implicit env misses mutations made after launch.
      env: options?.env ?? process.env,
      stderr: "pipe",
      stdin: "ignore",
      stdout: "pipe",
    });

    return {
      exitCode: child.exitCode,
      signalCode: child.signalCode ?? null,
      stdout: child.stdout.toString(),
      stderr: child.stderr.toString(),
    };
  } catch (error) {
    return {
      exitCode: null,
      signalCode: null,
      stdout: "",
      stderr: String(error),
      error,
    };
  }
};

export const runSync = (cmd: readonly string[], options?: ProcessOptions) => {
  const result = probeSync(cmd, options);

  if (!succeeded(result)) {
    throw failure(cmd, result);
  }

  return result.stdout;
};

export const inheritSync = (
  cmd: readonly string[],
  options?: ProcessOptions
) => {
  try {
    const result = Bun.spawnSync([...cmd], {
      ...options,
      env: options?.env ?? process.env,
      stderr: "inherit",
      stdin: "inherit",
      stdout: "inherit",
    });

    return result.exitCode ?? 1;
  } catch (error) {
    process.stderr.write(
      `Command ${JSON.stringify(cmd)} failed: ${String(error)}\n`
    );

    return 1;
  }
};

export const runAsync = async (
  cmd: readonly string[],
  options?: AsyncProcessOptions
) => {
  const maxBuffer = options?.maxBuffer ?? 1024 * 1024;

  const child = (() => {
    try {
      return Bun.spawn([...cmd], {
        ...options,
        env: options?.env ?? process.env,
        maxBuffer,
        stderr: "pipe",
        stdin: "ignore",
        stdout: "pipe",
      });
    } catch (error) {
      throw failure(cmd, {
        exitCode: null,
        signalCode: null,
        stdout: "",
        stderr: String(error),
        error,
      });
    }
  })();

  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  const { exitCode, signalCode } = child;
  const result = { exitCode, signalCode, stdout, stderr };

  // A short-lived child can exit before Bun can signal it for excess output.
  if (
    Math.max(Buffer.byteLength(stdout), Buffer.byteLength(stderr)) > maxBuffer
  ) {
    throw failure(cmd, result, `exceeded maxBuffer of ${maxBuffer} bytes`);
  }

  if (!succeeded(result)) {
    throw failure(cmd, result);
  }

  return { stdout, stderr };
};

type OwnedProcessOptions = ProcessOptions &
  Pick<Bun.Spawn.SpawnOptions<"ignore", "pipe", "pipe">, "ipc">;

type StopSignal = "SIGTERM" | "SIGINT" | "SIGKILL";

/** Owns one direct child. Always call close in a finally block; the child owns any descendants it launches. */
export const spawnOwned = (
  cmd: readonly string[],
  options?: OwnedProcessOptions
) => {
  const child = Bun.spawn([...cmd], {
    ...options,
    env: options?.env ?? process.env,
    stderr: "pipe",
    stdin: "ignore",
    stdout: "pipe",
  });

  const drains = new AbortController();

  const drain = async (pipe: ReadableStream<Uint8Array>) =>
    await new Response(
      pipe.pipeThrough(new TransformStream(), { signal: drains.signal })
    ).text();

  const snapshot = (stdout = "", stderr = ""): ProcessResult => ({
    exitCode: child.exitCode,
    signalCode: child.signalCode,
    stderr,
    stdout,
  });

  const collect = async (): Promise<ProcessResult> => {
    const [stdout, stderr, exit] = await Promise.allSettled([
      drain(child.stdout),
      drain(child.stderr),
      child.exited,
    ]);

    const output = snapshot(
      stdout.status === "fulfilled" ? stdout.value : "",
      stderr.status === "fulfilled" ? stderr.value : ""
    );

    const rejected = [stdout, stderr, exit].find(
      (entry) => entry.status === "rejected"
    );

    return rejected === undefined
      ? output
      : { ...output, error: rejected.reason };
  };

  const result = collect();

  const send = (signal: StopSignal | "SIGSTOP") => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill(signal);
    }
  };

  const wait = Effect.promise(async () => await result).pipe(
    Effect.timeoutOption("2 seconds")
  );

  const signalAndWait = async (signal: StopSignal) => {
    send(signal);
    const output = await Effect.runPromise(wait);

    if (Option.isSome(output) && output.value.error !== undefined) {
      throw failure(cmd, output.value, "failed while collecting output");
    }

    return Option.getOrUndefined(output);
  };

  const finish = async (signal: StopSignal) => {
    const stopped =
      (await signalAndWait(signal)) ?? (await signalAndWait("SIGKILL"));

    if (stopped !== undefined) {
      return stopped;
    }

    drains.abort();
    throw failure(
      cmd,
      snapshot(),
      "did not exit and drain its pipes after shutdown"
    );
  };

  return {
    close: once<StopSignal, Promise<ProcessResult>>(finish, "SIGTERM"),
    exitedBefore: (milestone: string) =>
      Effect.promise(async () => await child.exited).pipe(
        Effect.andThen(wait),
        Effect.flatMap((output) =>
          Effect.fail(
            failure(
              cmd,
              Option.getOrElse(output, snapshot),
              `exited before ${milestone}`
            )
          )
        )
      ),
    pause: () => {
      send("SIGSTOP");
    },
    pid: child.pid,
  };
};
