// Memoizes read-only `git` commands against unmodified copies created by `repoTemplate`,
// running real `git` once per `(template, args, env)` and falling through to native spawning
// the moment any file or directory in the copy diverges from its initial snapshot.
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Bytes, Effect, Layer, Predicate, Sink, Stream } from "effect";
import type { PlatformError } from "effect/PlatformError";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

interface EntryStamp {
  readonly isDir: boolean;
  readonly mode: bigint;
  readonly mtimeNs: bigint;
  readonly path: string;
  readonly size: bigint;
}

interface TrackedCopy {
  readonly copy: string;
  readonly copyReal: string;
  readonly entries: readonly EntryStamp[];
  readonly template: string;
  readonly templateReal: string;
}

interface CachedResult {
  readonly exitCode: ChildProcessSpawner.ExitCode;
  readonly stderr: Uint8Array;
  readonly stdout: Uint8Array;
}

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "cat-file",
  "check-ignore",
  "describe",
  "diff",
  "for-each-ref",
  "log",
  "ls-files",
  "ls-tree",
  "merge-base",
  "rev-parse",
  "show",
  "show-ref",
  "status",
]);

const SKIPPED_FLAGS = new Set([
  "--literal-pathspecs",
  "--no-optional-locks",
  "--no-pager",
]);

const trackedCopies = new Map<string, TrackedCopy>();
const cachedOutputs = new Map<string, Promise<CachedResult>>();
const resolvedOutputs = new Map<string, CachedResult>();

const emptyBytes = new Uint8Array(0);
const HEX_OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

const fastLocalGit = (
  repoDir: string,
  subcommand: string,
  subArgs: readonly string[]
): CachedResult | undefined => {
  if (subcommand !== "rev-parse") {
    return;
  }

  try {
    const resolved = path.resolve(repoDir);

    if (!lstatSync(path.join(resolved, ".git")).isDirectory()) {
      return;
    }

    if (subArgs.length === 1 && subArgs[0] === "--show-toplevel") {
      return {
        exitCode: ChildProcessSpawner.ExitCode(0),
        stderr: emptyBytes,
        stdout: encoder.encode(`${realpathSync(resolved)}\n`),
      };
    }

    if (
      subArgs.length === 3 &&
      subArgs[0] === "--verify" &&
      subArgs[1] === "-q" &&
      subArgs[2] === "HEAD"
    ) {
      const headText = readFileSync(
        path.join(resolved, ".git", "HEAD"),
        "utf-8"
      ).trim();

      if (HEX_OID.test(headText)) {
        return {
          exitCode: ChildProcessSpawner.ExitCode(0),
          stderr: emptyBytes,
          stdout: encoder.encode(`${headText}\n`),
        };
      }

      if (headText.startsWith("ref: ")) {
        const refPath = headText.slice("ref: ".length).trim();

        const oid = readFileSync(
          path.join(resolved, ".git", refPath),
          "utf-8"
        ).trim();

        if (HEX_OID.test(oid)) {
          return {
            exitCode: ChildProcessSpawner.ExitCode(0),
            stderr: emptyBytes,
            stdout: encoder.encode(`${oid}\n`),
          };
        }
      }
    }
  } catch {
    // Fall back to real git when the repository layout or HEAD cannot be read directly.
  }
};

const snapshotTree = (root: string): readonly EntryStamp[] => {
  const entries: EntryStamp[] = [];
  const objectsDir = path.join(root, ".git", "objects");

  const walk = (dir: string) => {
    const dirStat = lstatSync(dir, { bigint: true });
    entries.push({
      isDir: true,
      mode: dirStat.mode,
      mtimeNs: dirStat.mtimeNs,
      path: dir,
      size: dirStat.size,
    });

    if (dir === objectsDir) {
      return;
    }

    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      const stat = lstatSync(full, { bigint: true });

      if (stat.isDirectory()) {
        walk(full);
      } else {
        entries.push({
          isDir: false,
          mode: stat.mode,
          mtimeNs: stat.mtimeNs,
          path: full,
          size: stat.size,
        });
      }
    }
  };

  walk(root);

  return entries;
};

const isCopyUnmodified = (entry: TrackedCopy): boolean => {
  try {
    for (const item of entry.entries) {
      const stat = lstatSync(item.path, { bigint: true });

      if (
        stat.isDirectory() !== item.isDir ||
        stat.mode !== item.mode ||
        stat.mtimeNs !== item.mtimeNs ||
        stat.size !== item.size
      ) {
        return false;
      }
    }

    return true;
  } catch {
    return false;
  }
};

const evictCopy = (entry: TrackedCopy) => {
  trackedCopies.delete(entry.copy);
  trackedCopies.delete(entry.copyReal);
};

/** Records an unmodified copy produced by `repoTemplate` so read-only Git queries can be served from the template cache. */
export const trackTemplateCopy = (template: string, copy: string) => {
  const resolvedCopy = path.resolve(copy);
  const resolvedTemplate = path.resolve(template);
  const copyReal = realpathSync(resolvedCopy);
  const templateReal = realpathSync(resolvedTemplate);

  const entry: TrackedCopy = {
    copy: resolvedCopy,
    copyReal,
    entries: snapshotTree(copyReal),
    template: resolvedTemplate,
    templateReal,
  };

  trackedCopies.set(resolvedCopy, entry);
  trackedCopies.set(copyReal, entry);
};

const isReadOnlySubcommand = (
  subcommand: string,
  rest: readonly string[]
): boolean => {
  if (subcommand === "worktree") {
    return rest[0] === "list";
  }

  if (subcommand === "diff") {
    return !rest.some(
      (arg) => arg === "--output" || arg.startsWith("--output=")
    );
  }

  return READ_ONLY_GIT_SUBCOMMANDS.has(subcommand);
};

const parseReadOnlyGit = (args: readonly string[]) => {
  let repoDir: string | undefined;
  let repoIndex = -1;
  let i = 0;

  while (i < args.length) {
    const arg = args[i];

    if (arg === undefined) {
      break;
    }

    if (arg === "-C") {
      if (repoDir !== undefined || i + 1 >= args.length) {
        return;
      }

      repoDir = args[i + 1];
      repoIndex = i + 1;
      i += 2;
      continue;
    }

    if (arg === "-c") {
      if (i + 1 >= args.length) {
        return;
      }

      i += 2;
      continue;
    }

    if (SKIPPED_FLAGS.has(arg)) {
      i += 1;
      continue;
    }

    if (arg.startsWith("-") || repoDir === undefined) {
      return;
    }

    const rest = args.slice(i + 1);

    if (!isReadOnlySubcommand(arg, rest)) {
      return;
    }

    return { repoDir, repoIndex, subArgs: rest, subcommand: arg };
  }
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const rewriteBytes = (
  bytes: Uint8Array,
  from: string,
  to: string
): Uint8Array => {
  if (bytes.byteLength === 0 || from === to) {
    return bytes;
  }

  const text = decoder.decode(bytes);

  if (!text.includes(from)) {
    return bytes;
  }

  return encoder.encode(text.replaceAll(from, to));
};

const rewriteOutput = (
  bytes: Uint8Array,
  entry: TrackedCopy,
  requestedDir: string
): Uint8Array => {
  const realTarget =
    path.resolve(requestedDir) === entry.copyReal ? entry.copyReal : entry.copy;

  let out = rewriteBytes(bytes, entry.templateReal, entry.copyReal);
  out = rewriteBytes(out, entry.template, realTarget);

  return out;
};

const collectBytes = (
  stream: Stream.Stream<Uint8Array, PlatformError>
): Effect.Effect<Uint8Array, PlatformError> =>
  stream.pipe(
    Stream.runCollect,
    Effect.map((chunks) => Bytes.concat(chunks))
  );

const combineOutput = (stdout: Uint8Array, stderr: Uint8Array): Uint8Array => {
  if (stderr.byteLength === 0) {
    return stdout;
  }

  if (stdout.byteLength === 0) {
    return stderr;
  }

  return Bytes.concat([stdout, stderr]);
};

const makeCachedHandle = (
  stdout: Uint8Array,
  stderr: Uint8Array,
  exitCode: ChildProcessSpawner.ExitCode
): ChildProcessSpawner.ChildProcessHandle => {
  const all = combineOutput(stdout, stderr);

  return ChildProcessSpawner.makeHandle({
    all: all.byteLength === 0 ? Stream.empty : Stream.make(all),
    exitCode: Effect.succeed(exitCode),
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    pid: ChildProcessSpawner.ProcessId(process.pid),
    stderr: stderr.byteLength === 0 ? Stream.empty : Stream.make(stderr),
    stdin: Sink.drain,
    stdout: stdout.byteLength === 0 ? Stream.empty : Stream.make(stdout),
    unref: Effect.succeed(Effect.void),
  });
};

const stringArgs = (
  args: ChildProcess.StandardCommand["args"]
): readonly string[] | undefined => {
  const out: string[] = [];

  for (const arg of args) {
    if (!Predicate.isString(arg)) {
      return;
    }

    out.push(arg);
  }

  return out;
};

const cacheEnvKey = (env: ChildProcess.CommandOptions["env"]) => {
  if (env === undefined) {
    return [
      process.env.GIT_CONFIG_GLOBAL ?? "",
      process.env.GIT_CONFIG_NOSYSTEM ?? "",
      [],
    ];
  }

  const entries: [string, string | undefined][] = [];

  for (const [k, v] of Object.entries(env).toSorted(([a], [b]) =>
    a.localeCompare(b)
  )) {
    if (v !== undefined && !Predicate.isString(v)) {
      return;
    }

    entries.push([k, v]);
  }

  return [
    process.env.GIT_CONFIG_GLOBAL ?? "",
    process.env.GIT_CONFIG_NOSYSTEM ?? "",
    entries,
  ];
};

const nativeSpawnerLayer = NodeChildProcessSpawner.layer.pipe(
  Layer.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer))
);

const extractCacheableGit = (command: ChildProcess.Command) => {
  if (
    !ChildProcess.isStandardCommand(command) ||
    command.command !== "git" ||
    command.options.shell === true ||
    process.env.GIT_DIR !== undefined ||
    process.env.GIT_WORK_TREE !== undefined
  ) {
    return;
  }

  const args = stringArgs(command.args);

  if (args === undefined) {
    return;
  }

  const parsed = parseReadOnlyGit(args);

  if (parsed === undefined) {
    return;
  }

  const resolvedRepo = path.resolve(parsed.repoDir);

  if (
    command.options.cwd !== undefined &&
    path.resolve(command.options.cwd) !== resolvedRepo
  ) {
    return;
  }

  const envKey = cacheEnvKey(command.options.env);

  if (envKey === undefined) {
    return;
  }

  return { args, envKey, parsed, resolvedRepo };
};

const runAndCache = (
  native: ChildProcessSpawner.ChildProcessSpawner["Service"],
  cache: Map<string, Promise<CachedResult>>,
  resolved: Map<string, CachedResult>,
  key: string,
  command: ChildProcess.Command,
  transform: (result: CachedResult) => ChildProcessSpawner.ChildProcessHandle
) => {
  const ready = resolved.get(key);

  if (ready !== undefined) {
    return Effect.succeed(transform(ready));
  }

  const existing = cache.get(key);

  if (existing !== undefined) {
    return Effect.promise(() => existing).pipe(Effect.map(transform));
  }

  const pending = Promise.withResolvers<CachedResult>();
  cache.set(key, pending.promise);

  return Effect.gen(function* runCachedGit() {
    const handle = yield* native.spawn(command);

    const [exitCode, stdout, stderr] = yield* Effect.all(
      [
        handle.exitCode,
        collectBytes(handle.stdout),
        collectBytes(handle.stderr),
      ],
      { concurrency: 3 }
    );

    const result: CachedResult = { exitCode, stderr, stdout };
    resolved.set(key, result);
    pending.resolve(result);

    return transform(result);
  }).pipe(
    Effect.scoped,
    Effect.onError(() =>
      Effect.sync(() => {
        cache.delete(key);
        pending.reject(new Error("cached git command failed"));
      })
    )
  );
};

/**
 * Wraps `NodeChildProcessSpawner` so read-only `git` commands against `repoDir` reuse results keyed by `version()`,
 * useful for fixtures whose working tree cycles through a small set of known edit states.
 */
export const versionedGitSpawnerLayer = (
  repoDir: string,
  version: () => string
): Layer.Layer<ChildProcessSpawner.ChildProcessSpawner> => {
  const resolvedRepo = path.resolve(repoDir);
  const realRepo = realpathSync(resolvedRepo);
  const cache = new Map<string, Promise<CachedResult>>();
  const resolved = new Map<string, CachedResult>();

  return Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.gen(function* makeVersionedSpawner() {
      const native = yield* ChildProcessSpawner.ChildProcessSpawner;

      return ChildProcessSpawner.make((command) => {
        const info = extractCacheableGit(command);

        if (
          info === undefined ||
          (info.resolvedRepo !== resolvedRepo && info.resolvedRepo !== realRepo)
        ) {
          return native.spawn(command);
        }

        const key = JSON.stringify([version(), info.args, info.envKey]);

        return runAndCache(native, cache, resolved, key, command, (result) =>
          makeCachedHandle(result.stdout, result.stderr, result.exitCode)
        );
      });
    })
  ).pipe(Layer.provide(nativeSpawnerLayer));
};

/**
 * Wraps `NodeChildProcessSpawner` so read-only `git` commands against unmodified `repoTemplate` copies reuse
 * template outputs instead of spawning repeated `git` subprocesses.
 */
export const cachedGitSpawnerLayer: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner> =
  Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.gen(function* makeCachedSpawner() {
      const native = yield* ChildProcessSpawner.ChildProcessSpawner;

      return ChildProcessSpawner.make((command) => {
        const info = extractCacheableGit(command);

        if (info === undefined) {
          return native.spawn(command);
        }

        const fast = fastLocalGit(
          info.parsed.repoDir,
          info.parsed.subcommand,
          info.parsed.subArgs
        );

        if (fast !== undefined) {
          return Effect.succeed(
            makeCachedHandle(fast.stdout, fast.stderr, fast.exitCode)
          );
        }

        const entry = trackedCopies.get(info.resolvedRepo);

        if (entry === undefined) {
          return native.spawn(command);
        }

        if (!isCopyUnmodified(entry)) {
          evictCopy(entry);

          return native.spawn(command);
        }

        const templateArgs = [...info.args];
        templateArgs[info.parsed.repoIndex] = entry.templateReal;

        const key = JSON.stringify([
          entry.templateReal,
          templateArgs,
          info.envKey,
        ]);

        const templateCommand = ChildProcess.make(
          "git",
          templateArgs,
          ChildProcess.isStandardCommand(command)
            ? { ...command.options, cwd: undefined }
            : { cwd: undefined }
        );

        return runAndCache(
          native,
          cachedOutputs,
          resolvedOutputs,
          key,
          templateCommand,
          (result) =>
            makeCachedHandle(
              rewriteOutput(result.stdout, entry, info.parsed.repoDir),
              rewriteOutput(result.stderr, entry, info.parsed.repoDir),
              result.exitCode
            )
        );
      });
    })
  ).pipe(Layer.provide(nativeSpawnerLayer));

export interface FakeCommandResponse {
  readonly exitCode?: number;
  readonly stderr?: string | Uint8Array;
  readonly stdout?: string | Uint8Array;
}

const toBytes = (value: string | Uint8Array | undefined): Uint8Array => {
  if (value === undefined) {
    return emptyBytes;
  }

  return Predicate.isString(value) ? encoder.encode(value) : value;
};

/** Replaces one external CLI in-process (zero subprocess spawns) while keeping `cachedGitSpawnerLayer` for Git. */
export const fakeCommandLayer = (
  name: string,
  handle: (args: readonly string[]) => FakeCommandResponse
): Layer.Layer<ChildProcessSpawner.ChildProcessSpawner> =>
  Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.gen(function* makeFakeCommand() {
      const inner = yield* ChildProcessSpawner.ChildProcessSpawner;

      return ChildProcessSpawner.make((command) => {
        if (
          ChildProcess.isStandardCommand(command) &&
          command.command === name
        ) {
          const args = command.args.filter(Predicate.isString);
          const reply = handle(args);

          return Effect.succeed(
            makeCachedHandle(
              toBytes(reply.stdout),
              toBytes(reply.stderr),
              ChildProcessSpawner.ExitCode(reply.exitCode ?? 0)
            )
          );
        }

        return inner.spawn(command);
      });
    })
  ).pipe(Layer.provide(cachedGitSpawnerLayer));
