import path from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Data, Schema, Effect, FileSystem, Layer, Path } from "effect";

import * as Scratch from "../scratch.ts";
import { resolveBunCache, validateBunCache } from "./bun-cache.ts";

export { resolveBunCache } from "./bun-cache.ts";

const packagePath = "packages/opencode-directorate";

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

class CommandFailureError extends Data.TaggedError("CommandFailureError")<{
  readonly message: string;
  readonly diagnostics: readonly string[];
}> {
  constructor(
    command: string,
    status: string | number,
    output: string,
    errors: string
  ) {
    super({
      message: `${command} (${status}):\n${errors}${output}`,
      diagnostics: `${errors}\n${output}`
        .split(/\r?\n/u)
        .filter((line) => diagnostic.test(line)),
    });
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

  const options: Bun.Spawn.SpawnOptions<"ignore", "pipe", "pipe"> = {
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

  if (signal?.aborted === true) {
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

    if (!(await Bun.file(manifest).exists())) {
      throw new Error(`Missing historical workspace manifest: ${manifest}`);
    }

    args.push("--filter", `./${packagePath}`);
  }

  try {
    await command(checkout, "bun", [...args, "--offline"], signal, env);
  } catch (error) {
    if (
      !Schema.is(Schema.instanceOf(CommandFailureError))(error) ||
      error.diagnostics.length === 0 ||
      !error.diagnostics.every((line) => offlineCacheMiss.test(line))
    ) {
      throw error;
    }

    await command(checkout, "bun", args, signal, env);
  }
};

const git = async (
  root: string,
  args: readonly string[],
  signal?: AbortSignal
) => await command(root, "git", args, signal);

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
    [
      "-c",
      "core.autocrlf=false",
      "archive",
      "--format=tar",
      `--output=${archive}`,
      tree,
    ],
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
  entry: Bun.pathToFileURL(path.join(source, "index.ts")),
  packageRoot,
});

const listWorktreePaths = async (repoRoot: string): Promise<string[]> => {
  try {
    const worktrees = await git(repoRoot, [
      "worktree",
      "list",
      "--porcelain",
      "-z",
    ]);

    return worktrees
      .split("\0")
      .filter((entry) => entry.startsWith("worktree "))
      .map((entry) => entry.slice("worktree ".length));
  } catch (error) {
    if (
      !Schema.is(Schema.instanceOf(CommandFailureError))(error) ||
      !/unknown (?:switch|option)[`'" ]+z/iu.test(error.message)
    ) {
      throw error;
    }

    const worktrees = await git(repoRoot, ["worktree", "list", "--porcelain"]);

    return worktrees
      .split(/\r?\n/u)
      .filter((entry) => entry.startsWith("worktree "))
      .map((entry) => entry.slice("worktree ".length));
  }
};

const normalizeWorktreePath = (value: string) => {
  const resolved = path.resolve(value);

  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};

const removeWorktree = async (repoRoot: string, checkout: string) => {
  const worktrees = await listWorktreePaths(repoRoot);
  const target = normalizeWorktreePath(checkout);

  if (!worktrees.some((entry) => normalizeWorktreePath(entry) === target)) {
    return;
  }

  try {
    await git(repoRoot, ["worktree", "remove", "--force", checkout]);
  } catch (error) {
    if (process.platform !== "win32") {
      throw error;
    }

    await Effect.runPromise(
      FileSystem.FileSystem.use((fs) =>
        fs.remove(checkout, { force: true, recursive: true })
      ).pipe(Effect.provide(NodeFileSystem.layer))
    );
    await git(repoRoot, ["worktree", "prune"]);
  }
};

const withInstalledRevision = async <T>(
  options: Extract<Options, { mode: "installed" }>,
  commit: string,
  scratch: string,
  home: string,
  deliver: (materialized: Revision) => Promise<T>
) => {
  const { repoRoot, signal } = options;
  const checkout = path.join(scratch, "worktree");
  const configuredCache = process.env["BUN_INSTALL_CACHE_DIR"];

  const cache =
    configuredCache === undefined
      ? resolveBunCache(repoRoot)
      : validateBunCache(configuredCache);

  try {
    await git(
      repoRoot,
      [
        "-c",
        "core.autocrlf=false",
        "worktree",
        "add",
        "--detach",
        checkout,
        commit,
      ],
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
    await removeWorktree(repoRoot, checkout);
  }
};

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

  return await Effect.runPromise(
    Effect.gen(function* materializeRevision() {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;

      const scratch = yield* Scratch.makeScratchDir("directorate-revision-", {
        realPath: true,
      });

      if (options.mode === "overlap") {
        const packageRoot = yield* fs.realPath(options.candidatePackageRoot);

        const source = yield* Scratch.makeScratchDir(".directorate-revision-", {
          directory: packageRoot,
        });

        const archive = paths.join(scratch, "src.tar");

        yield* Effect.promise(async () => {
          await extractRevision(
            repoRoot,
            `${commit}:${packagePath}/src`,
            archive,
            source,
            signal
          );
        });

        return yield* Effect.promise(
          async () => await deliver(revision(commit, packageRoot, source))
        );
      }

      const home = paths.join(scratch, "home");
      yield* fs.makeDirectory(home);

      return yield* Effect.promise(
        async () =>
          await withInstalledRevision(options, commit, scratch, home, deliver)
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer))
    )
  );
};
