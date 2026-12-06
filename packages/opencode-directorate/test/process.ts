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
  { exitCode, signalCode, stderr, error }: ProcessResult,
  reason = "failed"
) =>
  new Error(
    `Command ${JSON.stringify(cmd)} ${reason} (exitCode: ${exitCode}, signal: ${signalCode}):\n${stderr}`,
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
