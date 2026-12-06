import { spawnSync } from "node:child_process";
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
  const result = spawnSync(process.execPath, ["pm", "cache"], {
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
  | { readonly mode: "installed"; readonly packageOnly?: boolean }
  | { readonly mode: "overlap"; readonly candidatePackageRoot: string }
);

interface Revision {
  readonly commit: string;
  readonly packageRoot: string;
  readonly entry: URL;
}

const diagnostic = /^\s*(?:error|warn(?:ing)?|hint|notice)\b/iu;

const offlineCacheMiss =
  /^error: --offline: (?:(?:git repository for )?"[^"\r\n]+" is not in the cache|no cached manifest for "[^"\r\n]+")$/u;

class CommandFailureError extends Error {
  readonly diagnostics: readonly string[];

  constructor(
    command: string,
    status: string | number,
    output: string,
    errors: string
  ) {
    super(`${command} (${status}):\n${errors}${output}`);
    this.name = "CommandFailureError";
    this.diagnostics = `${errors}\n${output}`
      .split(/\r?\n/u)
      .filter((line) => diagnostic.test(line));
  }
}

const command = async (
  cwd: string,
  executable: string,
  args: readonly string[],
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv
) => {
  signal?.throwIfAborted();

  const options: Bun.SpawnOptions.OptionsObject<"ignore", "pipe", "pipe"> = {
    cwd,
    stderr: "pipe",
    stdin: "ignore",
    stdout: "pipe",
  };

  if (env !== undefined) {
    options.env = { ...env };
  }

  if (signal !== undefined) {
    options.signal = signal;
  }

  // The checkout's isolated HOME need not contain a Bun version-manager setup.
  const child = Bun.spawn(
    [executable === "bun" ? process.execPath : executable, ...args],
    options
  );

  const [code, output, errors] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);

  if (signal?.aborted) {
    throw signal.reason;
  }

  if (
    code === 0 &&
    (executable !== "bun" ||
      !`${errors}\n${output}`
        .split(/\r?\n/u)
        .some((line) => diagnostic.test(line)))
  ) {
    return output;
  }

  throw new CommandFailureError(
    `${executable} ${args.join(" ")}`,
    child.signalCode ?? code,
    output,
    errors
  );
};

export const installRevision = async (
  checkout: string,
  env: NodeJS.ProcessEnv,
  packageOnly: boolean,
  signal?: AbortSignal
) => {
  const args = ["install", "--frozen-lockfile", "--no-progress"];

  if (packageOnly) {
    // Keep the historical workspace's own dependencies and scripts. The
    // monorepo root's development tools aren't needed to load the package.
    const manifest = path.join(checkout, packagePath, "package.json");

    if (!statSync(manifest, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Missing historical workspace manifest: ${manifest}`);
    }

    args.push("--filter", `./${packagePath}`);
  }

  try {
    await command(checkout, "bun", [...args, "--offline"], signal, env);
  } catch (error) {
    if (
      !(error instanceof CommandFailureError) ||
      error.diagnostics.length === 0 ||
      !error.diagnostics.every((line) => offlineCacheMiss.test(line))
    ) {
      throw error;
    }

    await command(checkout, "bun", args, signal, env);
  }
};

const git = (root: string, args: readonly string[], signal?: AbortSignal) =>
  command(root, "git", args, signal);

export const resolveRevision = async (
  repoRoot: string,
  ref: string,
  signal?: AbortSignal
) => {
  const resolved = await git(
    repoRoot,
    ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
    signal
  );

  return resolved.trim();
};

export const extractRevision = async (
  repoRoot: string,
  tree: string,
  archive: string,
  destination: string,
  signal?: AbortSignal
) => {
  await git(
    repoRoot,
    ["archive", "--format=tar", `--output=${archive}`, tree],
    signal
  );
  await command(repoRoot, "tar", ["-xf", archive, "-C", destination], signal);
};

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

  const commit = await resolveRevision(repoRoot, ref, signal);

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
        await extractRevision(
          repoRoot,
          `${commit}:${packagePath}/src`,
          path.join(scratch, "src.tar"),
          source,
          signal
        );

        return await deliver(revision(commit, packageRoot, source));
      } finally {
        await rm(source, { force: true, recursive: true });
      }
    }

    const checkout = path.join(scratch, "worktree");
    const configuredCache = process.env["BUN_INSTALL_CACHE_DIR"];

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
      await installRevision(
        checkout,
        {
          BUN_INSTALL_CACHE_DIR: cache,
          HOME: home,
          NO_COLOR: "1",
          PATH: process.env["PATH"],
          TMPDIR: scratch,
        },
        options.packageOnly === true,
        signal
      );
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
