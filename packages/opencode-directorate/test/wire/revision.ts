import { spawn, spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const packagePath = "packages/opencode-directorate";

const validateBunCache = (cache: string) => {
  if (
    !path.isAbsolute(cache) ||
    cache.includes("\n") ||
    cache.includes("\r") ||
    cache.includes("\0") ||
    !statSync(cache, { throwIfNoEntry: false })?.isDirectory()
  ) {
    throw new Error(`Invalid Bun cache directory: ${JSON.stringify(cache)}`);
  }

  return cache;
};

export const resolveBunCache = (cwd: string) => {
  const result = spawnSync("bun", ["pm", "cache"], {
    cwd,
    encoding: "utf-8",
  });

  if (result.error || result.status !== 0 || result.stderr !== "") {
    throw new Error(`bun pm cache failed: ${result.stderr ?? ""}`, {
      cause: result.error,
    });
  }

  return validateBunCache(result.stdout);
};

type Options = {
  readonly repoRoot: string;
  readonly ref: string;
  readonly signal?: AbortSignal;
} & (
  | { readonly mode: "installed" }
  | { readonly mode: "overlap"; readonly candidatePackageRoot: string }
);

interface Revision {
  readonly commit: string;
  readonly packageRoot: string;
  readonly entry: URL;
}

const command = (
  cwd: string,
  executable: string,
  args: readonly string[],
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv
) => {
  signal?.throwIfAborted();

  const child = spawn(executable, args, {
    cwd,
    detached: true,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const closed = Promise.withResolvers<string>();

  let output = "";
  let errors = "";
  let launchError: Error | undefined;

  const abort = () => {
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (!(
          error instanceof Error &&
          "code" in error &&
          error.code === "ESRCH"
        )) {
          launchError = new Error(`Could not stop ${executable}`, {
            cause: error,
          });
        }
      }
    }
  };

  child.stdout.setEncoding("utf-8").on("data", (chunk: string) => {
    output += chunk;
  });
  child.stderr.setEncoding("utf-8").on("data", (chunk: string) => {
    errors += chunk;
  });
  child.once("error", (error) => {
    launchError = error;
  });
  child.once("close", (code, termination) => {
    signal?.removeEventListener("abort", abort);

    if (launchError !== undefined) {
      closed.reject(launchError);
    } else if (signal?.aborted) {
      closed.reject(signal.reason);
    } else if (
      code === 0 &&
      (executable !== "bun" ||
        !/^\s*(?:error|warn(?:ing)?|hint|notice)\b/imu.test(
          `${errors}\n${output}`
        ))
    ) {
      closed.resolve(output);
    } else {
      closed.reject(
        new Error(
          `${executable} ${args.join(" ")} (${termination ?? code}):\n${errors}${output}`
        )
      );
    }
  });

  signal?.addEventListener("abort", abort, { once: true });

  if (signal?.aborted) {
    abort();
  }

  return closed.promise;
};

const git = (root: string, args: readonly string[], signal?: AbortSignal) =>
  command(root, "git", args, signal);

const revision = (
  commit: string,
  packageRoot: string,
  source: string
): Revision => ({
  commit,
  entry: pathToFileURL(path.join(source, "index.ts")),
  packageRoot,
});

/** Keep revision paths inside the callback. On abort the callback must stop and reap its own work. */
export const withRevision = async <T>(
  options: Options,
  use: (materialized: Revision) => Promise<T>
): Promise<T> => {
  const { repoRoot, ref, signal } = options;

  const resolved = await git(
    repoRoot,
    ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
    signal
  );

  const commit = resolved.trim();

  const deliver = async (materialized: Revision) => {
    signal?.throwIfAborted();
    const result = await use(materialized);
    signal?.throwIfAborted();

    return result;
  };

  const scratch = await mkdtemp(
    path.join(await realpath(tmpdir()), "directorate-revision-")
  );

  try {
    if (options.mode === "overlap") {
      const packageRoot = await realpath(options.candidatePackageRoot);

      const source = await mkdtemp(
        path.join(packageRoot, ".directorate-revision-")
      );

      try {
        const archive = path.join(scratch, "src.tar");
        await git(
          repoRoot,
          [
            "archive",
            "--format=tar",
            `--output=${archive}`,
            `${commit}:${packagePath}/src`,
          ],
          signal
        );
        await command(repoRoot, "tar", ["-xf", archive, "-C", source], signal);

        return await deliver(revision(commit, packageRoot, source));
      } finally {
        await rm(source, { force: true, recursive: true });
      }
    }

    const checkout = path.join(scratch, "worktree");
    const configuredCache = process.env.BUN_INSTALL_CACHE_DIR;

    const cache =
      configuredCache === undefined
        ? resolveBunCache(repoRoot)
        : validateBunCache(configuredCache);

    const home = path.join(scratch, "home");

    await mkdir(home);

    try {
      await git(
        repoRoot,
        ["worktree", "add", "--detach", checkout, commit],
        signal
      );
      await command(checkout, "bun", ["install", "--frozen-lockfile"], signal, {
        BUN_INSTALL_CACHE_DIR: cache,
        HOME: home,
        PATH: process.env.PATH,
        TMPDIR: scratch,
      });
      const packageRoot = path.join(checkout, packagePath);

      return await deliver(
        revision(commit, packageRoot, path.join(packageRoot, "src"))
      );
    } finally {
      // A killed checkout can register its path before filling the working tree.
      const worktrees = await git(repoRoot, [
        "worktree",
        "list",
        "--porcelain",
        "-z",
      ]);

      if (worktrees.split("\0").includes(`worktree ${checkout}`)) {
        await git(repoRoot, ["worktree", "remove", "--force", checkout]);
      }
    }
  } finally {
    await rm(scratch, { force: true, recursive: true });
  }
};
