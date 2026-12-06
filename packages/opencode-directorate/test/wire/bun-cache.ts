const isAbsolute = (cache: string) =>
  process.platform === "win32"
    ? /^(?:[a-z]:)?[/\\]/iu.test(cache)
    : cache.startsWith("/");

export const validateBunCache = (cache: string) => {
  const message = `Invalid Bun cache directory: ${JSON.stringify(cache)}`;

  if (!isAbsolute(cache) || /[\n\r\0]/u.test(cache)) {
    throw new Error(message);
  }

  try {
    // Opening the scan checks cwd even when the cache directory is empty.
    new Bun.Glob(".").scanSync({ cwd: cache }).next();
  } catch (error) {
    throw new Error(message, { cause: error });
  }

  return cache;
};

// This runs before the frozen install, so it cannot depend on installed packages.
export const resolveBunCache = (cwd: string) => {
  const result = (() => {
    try {
      return Bun.spawnSync([process.execPath, "pm", "cache"], {
        cwd,
        env: process.env,
        stderr: "pipe",
        stdout: "pipe",
      });
    } catch (error) {
      throw new Error(`bun pm cache failed: ${String(error)}`, {
        cause: error,
      });
    }
  })();

  const stderr = result.stderr.toString();

  if (!result.success || stderr !== "") {
    throw new Error(
      `bun pm cache failed (${result.signalCode ?? result.exitCode}): ${stderr}`
    );
  }

  return validateBunCache(result.stdout.toString());
};
