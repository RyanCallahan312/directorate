import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import type { BigIntStats, Dirent } from "node:fs";
import { devNull } from "node:os";
import path from "node:path";

import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  Data,
  Bytes,
  Deferred,
  Effect,
  Exit,
  Layer,
  Predicate,
  Sink,
  Stream,
} from "effect";
import type { PlatformError } from "effect/PlatformError";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

interface CachedResult {
  readonly exitCode: ChildProcessSpawner.ExitCode;
  readonly stderr: Uint8Array;
  readonly stdout: Uint8Array;
}

type StoredEntry =
  | (CachedResult & { readonly kind: "verbatim" })
  | (CachedResult & {
      readonly kind: "no-index";
      readonly operands: DiffOperands;
    })
  | {
      readonly kind: "repo-line" | "git-dir-line";
      readonly exitCode: ChildProcessSpawner.ExitCode;
    };

const sharedResults = new Map<
  string,
  Deferred.Deferred<StoredEntry | undefined>
>();

type LocalResults = Map<string, CachedResult>;

const trackedCopies = new Map<string, LocalResults>();

// Only config produced by initFixtureRepo and Git's own init defaults. Other
// config can consult files outside this fixture or invoke helpers.
const fixtureConfigLine =
  /^(?:\[(?:core|extensions|commit|tag|user)\]|(?:repositoryformatversion|filemode|logallrefupdates|ignorecase|precomposeunicode|autocrlf|objectformat|gpgsign|name|email)\s*=\s*[\w@.+ -]+|bare\s*=\s*false)?$/iu;

// These fixtures have a self-contained Git directory. Exclude linked worktrees,
// nested repositories, symlinks and alternate object stores from memoization.
const forbiddenGitPaths = new Set([
  path.join(".git", "commondir"),
  path.join(".git", "config.worktree"),
  path.join(".git", "objects", "info", "alternates"),
  path.join(".git", "objects", "info", "http-alternates"),
  path.join(".git", "worktrees"),
]);

const configPath = path.join(".git", "config");
const headPath = path.join(".git", "HEAD");
const indexPath = path.join(".git", "index");
const infoAttributesPath = path.join(".git", "info", "attributes");
const objectsPath = path.join(".git", "objects");
const refsPath = path.join(".git", "refs");
const fixtureHead = /^(?:ref: refs\/[^\n]+|[\da-f]{40}|[\da-f]{64})\n$/u;
const memoizeMetadata = process.platform !== "win32";
const validConfigs = new Set<string>();

const validFixtureConfig = (bytes: Buffer, key: string) => {
  if (validConfigs.has(key)) {
    return true;
  }

  const valid = bytes
    .toString("utf-8")
    .split("\n")
    .every((line) => fixtureConfigLine.test(line.trim()));

  if (valid) {
    if (validConfigs.size >= 256) {
      validConfigs.clear();
    }

    validConfigs.add(key);
  }

  return valid;
};

const sameMetadata = (a: BigIntStats, b: BigIntStats) =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.mode === b.mode &&
  a.size === b.size &&
  a.mtimeNs === b.mtimeNs &&
  a.ctimeNs === b.ctimeNs;

const readFingerprint = (
  file: string,
  relative: string,
  stat: BigIntStats
):
  | {
      digest: string;
      stamp: string;
      validConfig: boolean;
      validHead: boolean;
      hasAttributes: boolean;
    }
  | undefined => {
  const bytes = readFileSync(file);

  if (BigInt(bytes.length) !== stat.size) {
    return undefined;
  }

  const digest = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

  return {
    digest,
    stamp: `f${relative}\0${stat.mode}\0${stat.size}\0${digest}`,
    validConfig: relative === configPath && validFixtureConfig(bytes, digest),
    validHead:
      relative === headPath && fixtureHead.test(bytes.toString("utf-8")),
    // Git can read attributes from the index. Version 4 compresses path names.
    hasAttributes:
      relative === indexPath &&
      (bytes.length < 8 ||
        bytes.readUInt32BE(4) > 3 ||
        bytes.includes(".gitattributes")),
  };
};

const fileFingerprints = new Map<
  string,
  {
    relative: string;
    stat: BigIntStats;
    fingerprint: NonNullable<ReturnType<typeof readFingerprint>>;
  }
>();

const fileFingerprint = (file: string, relative: string, stat: BigIntStats) => {
  if (!memoizeMetadata) {
    return readFingerprint(file, relative, stat);
  }

  // ctime reflects inode changes even if a writer restores size and mtime.
  const previous = fileFingerprints.get(file);

  if (previous?.relative === relative && sameMetadata(previous.stat, stat)) {
    return previous.fingerprint;
  }

  const fingerprint = readFingerprint(file, relative, stat);

  if (fingerprint !== undefined) {
    if (fileFingerprints.size >= 4096) {
      fileFingerprints.clear();
    }

    fileFingerprints.set(file, { relative, stat, fingerprint });
  }

  return fingerprint;
};

const directoryListings = new Map<
  string,
  { stat: BigIntStats; entries: Dirent[] }
>();

const readEntries = (directory: string) =>
  readdirSync(directory, { withFileTypes: true }).toSorted((a, b) =>
    a.name < b.name ? -1 : Number(a.name !== b.name)
  );

const directoryEntries = (directory: string, known?: BigIntStats) => {
  if (!memoizeMetadata) {
    return readEntries(directory);
  }

  const stat = known ?? lstatSync(directory, { bigint: true });

  if (!stat.isDirectory()) {
    throw new Error(`Expected a directory: ${directory}`);
  }

  const previous = directoryListings.get(directory);

  // The listing records names and kinds; the walk still checks each child.
  if (previous !== undefined && sameMetadata(previous.stat, stat)) {
    return previous.entries;
  }

  const entries = readEntries(directory);

  if (entries.length > 128) {
    return entries;
  }

  if (directoryListings.size >= 1024) {
    directoryListings.clear();
  }

  directoryListings.set(directory, { stat, entries });

  return entries;
};

const canonicalRoots = new Map<string, { dev: bigint; ino: bigint }>();

const isCanonicalRoot = (root: string, stat: BigIntStats) => {
  const known = canonicalRoots.get(root);

  if (known?.dev === stat.dev && known.ino === stat.ino) {
    return true;
  }

  if (realpathSync(root) !== root) {
    return false;
  }

  if (memoizeMetadata && trackedCopies.has(root)) {
    if (canonicalRoots.size >= 512) {
      canonicalRoots.clear();
    }

    canonicalRoots.set(root, { dev: stat.dev, ino: stat.ino });
  }

  return true;
};

const contentStamp = (
  root: string
): { key: string; configKey: string; hasAttributes: boolean } | undefined => {
  try {
    const hash = new Bun.CryptoHasher("sha256");
    const uid = process.getuid?.();

    const rootStat = lstatSync(root, { bigint: true });
    const gitStat = lstatSync(path.join(root, ".git"), { bigint: true });

    if (
      !rootStat.isDirectory() ||
      !gitStat.isDirectory() ||
      (uid !== undefined &&
        (rootStat.uid !== BigInt(uid) || gitStat.uid !== BigInt(uid))) ||
      !isCanonicalRoot(root, rootStat)
    ) {
      return undefined;
    }

    let configKey: string | undefined;
    let validHead = false;
    let hasObjects = false;
    let hasRefs = false;
    let hasAttributes = false;

    hash.update(`${rootStat.mode}\0${gitStat.mode}\0`);

    const stampFile = (file: string, relative: string): boolean => {
      const stat = lstatSync(file, { bigint: true });

      if (!stat.isFile() || stat.nlink !== 1n) {
        return false;
      }

      const fingerprint = fileFingerprint(file, relative, stat);

      if (fingerprint === undefined) {
        return false;
      }

      if (fingerprint.validConfig) {
        configKey = fingerprint.digest;
      }

      validHead ||= fingerprint.validHead;
      hasAttributes ||= fingerprint.hasAttributes;
      hash.update(fingerprint.stamp);

      return true;
    };

    const walk = (relative: string, known?: BigIntStats): boolean => {
      hasObjects ||= relative === objectsPath;
      hasRefs ||= relative === refsPath;

      hash.update(`d${relative}\0`);
      const directory = path.join(root, relative);

      const entries = directoryEntries(directory, known);

      // Descendant lookups prove traversal for populated directories. Git
      // can still warn when it probes an absent file in an empty directory.
      if (entries.length === 0) {
        accessSync(directory, constants.X_OK);
      }

      for (const entry of entries) {
        const { name } = entry;
        const child = relative === "" ? name : `${relative}${path.sep}${name}`;
        const lower = name.toLowerCase();

        if (
          entry.isSymbolicLink() ||
          (lower === ".git" && child !== ".git") ||
          name.includes("\uFFFD") ||
          forbiddenGitPaths.has(child.toLowerCase())
        ) {
          return false;
        }

        hasAttributes ||=
          lower === ".gitattributes" ||
          child.toLowerCase() === infoAttributesPath ||
          (relative === ".git" && lower.startsWith("sharedindex."));

        if (
          entry.isDirectory()
            ? !walk(child, child === ".git" ? gitStat : undefined)
            : !stampFile(path.join(directory, name), child)
        ) {
          return false;
        }
      }

      return true;
    };

    return walk("", rootStat) &&
      configKey !== undefined &&
      validHead &&
      hasObjects &&
      hasRefs
      ? { key: hash.digest("hex"), configKey, hasAttributes }
      : undefined;
  } catch {
    // Disappearing or unreadable entries belong to native Git.
  }

  return undefined;
};

/** Registers a private copy; each read checks its current contents. */
export const trackTemplateCopy = (template: string, copy: string) => {
  if (path.resolve(template) !== path.resolve(copy)) {
    trackedCopies.set(path.resolve(copy), new Map());
  }
};

const collectBytes = (
  stream: Stream.Stream<Uint8Array, PlatformError>
): Effect.Effect<Uint8Array, PlatformError> =>
  stream.pipe(
    Stream.runCollect,
    Effect.map((chunks) => Bytes.concat(chunks))
  );

const makeCachedHandle = (
  stdout: Uint8Array,
  stderr: Uint8Array,
  exitCode: ChildProcessSpawner.ExitCode
): ChildProcessSpawner.ChildProcessHandle =>
  ChildProcessSpawner.makeHandle({
    all:
      stdout.byteLength === 0 && stderr.byteLength === 0
        ? Stream.empty
        : Stream.make(Bytes.concat([stdout, stderr])),
    exitCode: Effect.succeed(exitCode),
    exitStatus: Effect.succeed(
      Data.taggedEnum<ChildProcessSpawner.ExitStatus>().Exited({
        code: exitCode,
      })
    ),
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

const replay = (result: CachedResult) =>
  makeCachedHandle(
    new Uint8Array(result.stdout),
    new Uint8Array(result.stderr),
    result.exitCode
  );

const globalFlags = new Set([
  "--literal-pathspecs",
  "--no-optional-locks",
  "--no-pager",
]);

const gitSettings = new Set([
  "core.quotepath=off",
  "diff.suppressBlankEmpty=false",
  "diff.submodule=short",
]);

const readCommands = new Set([
  "blame",
  "cat-file",
  "check-ignore",
  "diff",
  "hash-object",
  "log",
  "ls-files",
  "ls-tree",
  "merge-base",
  "rev-parse",
  "show",
  "show-ref",
  "status",
  "symbolic-ref",
]);

const attributeReaders = new Set([
  "blame",
  "diff",
  "hash-object",
  "log",
  "show",
  "status",
]);

const readFlags = new Set([
  "--abbrev-ref",
  "--absolute-git-dir",
  "--cached",
  "--date=short",
  "--exclude-standard",
  "--end-of-options",
  "--exit-code",
  "--find-renames",
  "--format=%H",
  "--format=%h %ad %an %s",
  "--format=fuller",
  "--git-common-dir",
  "--git-dir",
  "--is-inside-work-tree",
  "--is-shallow-repository",
  "--name-only",
  "--name-status",
  "--no-color",
  "--no-ext-diff",
  "--no-renames",
  "--no-textconv",
  "--numstat",
  "--oneline",
  "--others",
  "--patch",
  "--porcelain",
  "--porcelain=v1",
  "--raw",
  "--short",
  "--show-toplevel",
  "--stage",
  "--stat",
  "--unified=3",
  "--verify",
  "-1",
  "-e",
  "-M",
  "-p",
  "-q",
  "-s",
  "-t",
  "-U3",
  "-v",
  "-z",
]);

const noIndexFlags = new Set([
  "--no-index",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "-M",
  "--unified=3",
  "--raw",
  "-z",
  "-p",
  "--no-renames",
  "--name-status",
  "--name-only",
  "--stat",
  "--exit-code",
]);

const noIndexOperands = (
  args: readonly string[]
): readonly [string, string] | undefined => {
  const separator = args.length - 3;
  const first = args[separator + 1];
  const second = args[separator + 2];
  const flags = args.slice(0, separator);

  if (
    args[separator] === "--" &&
    first !== undefined &&
    second !== undefined &&
    first !== "-" &&
    second !== "-" &&
    flags.includes("--no-index") &&
    flags.every((flag) => noIndexFlags.has(flag))
  ) {
    return [first, second] as const;
  }

  return undefined;
};

interface DiffOperand {
  readonly raw: string;
  readonly real: string;
}

type DiffOperands = readonly [DiffOperand, DiffOperand];

const operandFingerprint = (
  repo: string,
  operand: string
): { raw: string; real: string; key: string } | undefined => {
  if (operand === "/dev/null" || operand === devNull) {
    return { raw: operand, real: operand, key: "null" };
  }

  const file = path.isAbsolute(operand)
    ? operand
    : `${repo}${path.sep}${operand}`;

  const stat = lstatSync(file);

  if (stat.isFile()) {
    const bytes = readFileSync(file);

    if (bytes.length === stat.size) {
      return {
        raw: operand,
        real: realpathSync(file),
        key: `${stat.mode}:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`,
      };
    }
  }

  return undefined;
};

const operandStamp = (
  repo: string,
  operands: readonly [string, string]
):
  | {
      operands: readonly [
        { raw: string; real: string; key: string },
        { raw: string; real: string; key: string },
      ];
      key: string;
    }
  | undefined => {
  try {
    const first = operandFingerprint(repo, operands[0]);
    const second = operandFingerprint(repo, operands[1]);

    if (first !== undefined && second !== undefined) {
      return {
        operands: [first, second] as const,
        key: `${first.key}\0${second.key}`,
      };
    }
  } catch {
    // Missing or unreadable operands belong to native Git.
  }

  return undefined;
};

const canRelocateOperands = (operands: DiffOperands) => {
  const [first, second] = operands;

  return (
    operands.every(({ real }) => /^\/[\w./-]+$/u.test(real)) &&
    first.real !== second.real &&
    first.real !== second.raw &&
    first.raw !== second.real
  );
};

const fixtureRelative = (arg: string) =>
  !path.isAbsolute(arg) &&
  !arg.split("/").includes("..") &&
  (process.platform !== "win32" || !/[:\\]/u.test(arg));

const isReadOnly = (command: string, args: readonly string[]) => {
  if (command === "worktree") {
    return (
      args[0] === "list" &&
      args.slice(1).every((arg) => arg === "--porcelain" || arg === "-z")
    );
  }

  if (command === "hash-object") {
    const [separator, file] = args;

    return (
      args.length === 2 &&
      separator === "--" &&
      file !== undefined &&
      file !== "-" &&
      fixtureRelative(file)
    );
  }

  if (command === "symbolic-ref") {
    // A second operand changes the target of the ref.
    const ref = args.at(-1);

    return (
      ref !== undefined &&
      !ref.startsWith("-") &&
      fixtureRelative(ref) &&
      args.slice(0, -1).every((arg) => arg === "-q" || arg === "--short")
    );
  }

  // Even after "--", some commands accept file arguments that can escape the fixture.
  const separator = args.indexOf("--");
  const flags = separator === -1 ? args : args.slice(0, separator);
  const paths = separator === -1 ? [] : args.slice(separator + 1);

  return (
    readCommands.has(command) &&
    flags.every((arg) =>
      arg.startsWith("-")
        ? readFlags.has(arg) ||
          (command === "log" && /^-n\d+$/u.test(arg)) ||
          (command === "blame" && /^-L\d+,\d+$/u.test(arg))
        : fixtureRelative(arg) && !arg.includes("@{")
    ) &&
    paths.every((arg) => fixtureRelative(arg) && !arg.startsWith(":"))
  );
};

const cacheableRepo = (
  args: readonly string[]
):
  | {
      operands: readonly [string, string] | undefined;
      repo: string;
      subcommand: string;
      repoArg: number;
      commandArg: number;
    }
  | undefined => {
  let repo: string | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    if (arg === undefined || globalFlags.has(arg)) {
      continue;
    }

    if (arg === "-C" && repo === undefined) {
      const dir = args[index + 1];

      if (
        dir === undefined ||
        !path.isAbsolute(dir) ||
        path.resolve(dir) !== dir
      ) {
        return undefined;
      }

      repo = dir;
      index += 1;
      continue;
    }

    if (arg === "-c" && gitSettings.has(args[index + 1] ?? "")) {
      index += 1;
      continue;
    }

    const commandArgs = args.slice(index + 1);
    const operands = arg === "diff" ? noIndexOperands(commandArgs) : undefined;

    if (
      repo !== undefined &&
      (operands !== undefined || isReadOnly(arg, commandArgs))
    ) {
      return {
        operands,
        repo,
        subcommand: arg,
        repoArg: args.indexOf("-C") + 1,
        commandArg: index,
      };
    }

    return undefined;
  }

  return undefined;
};

const gitEnvironment = new Set([
  "GIT_ATTR_NOSYSTEM",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_PARAMETERS",
  "GIT_EXTERNAL_DIFF",
  "GIT_LITERAL_PATHSPECS",
  "GIT_OPTIONAL_LOCKS",
  "GIT_PAGER",
]);

const cacheableEnvironment = (
  options: ChildProcess.CommandOptions
): Record<string, string | undefined> | undefined => {
  const env: Record<string, string | undefined> =
    options.env === undefined || options.extendEnv === true
      ? { ...process.env }
      : {};

  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value !== undefined && !Predicate.isString(value)) {
      return undefined;
    }

    env[key] = value;
  }

  if (
    env["GIT_CONFIG_GLOBAL"] !== devNull ||
    env["GIT_CONFIG_NOSYSTEM"] !== "1" ||
    env["GIT_OPTIONAL_LOCKS"] !== "0" ||
    (env["GIT_CONFIG_PARAMETERS"] ?? "") !== "" ||
    (env["GIT_EXTERNAL_DIFF"] ?? "") !== "" ||
    Object.entries(env).some(
      ([key, value]) =>
        value !== undefined &&
        key.startsWith("GIT_") &&
        !gitEnvironment.has(key)
    ) ||
    env["PATH"]?.split(path.delimiter).some((dir) => !path.isAbsolute(dir)) ===
      true
  ) {
    return undefined;
  }

  return env;
};

const systemAttributesPaths = new Map<string | undefined, string | undefined>();

const systemAttributesPath = (env: Record<string, string | undefined>) => {
  const gitPath = env["PATH"];

  if (!systemAttributesPaths.has(gitPath)) {
    // Resolve the compiled-in path with the same Git the child would run.
    try {
      const result = Bun.spawnSync(["git", "var", "GIT_ATTR_SYSTEM"], {
        env,
        stderr: "pipe",
      });

      const file = result.stdout.toString().replace(/\r?\n$/u, "");

      systemAttributesPaths.set(
        gitPath,
        result.exitCode === 0 && path.isAbsolute(file) ? file : undefined
      );
    } catch {
      systemAttributesPaths.set(gitPath, undefined);
    }
  }

  return systemAttributesPaths.get(gitPath);
};

const configFileHash = (file: string): string | undefined => {
  const stat = statSync(file, { bigint: true, throwIfNoEntry: false });

  if (stat === undefined) {
    return undefined;
  }

  if (!stat.isFile()) {
    throw new Error(`Not a regular Git configuration file: ${file}`);
  }

  const fingerprint = fileFingerprint(file, file, stat);

  if (fingerprint === undefined) {
    throw new Error(`Git configuration changed while reading: ${file}`);
  }

  return fingerprint.digest;
};

const gitConfigFiles = (
  env: Record<string, string | undefined>,
  command: string
): string[] | undefined => {
  const fallback =
    env["HOME"] !== undefined && env["HOME"] !== ""
      ? path.join(env["HOME"], ".config")
      : undefined;

  const configHome =
    (env["XDG_CONFIG_HOME"] ?? "") === "" ? fallback : env["XDG_CONFIG_HOME"];

  if (configHome === undefined || !path.isAbsolute(configHome)) {
    return undefined;
  }

  const files = ["ignore", "attributes"].map((name) =>
    path.join(configHome, "git", name)
  );

  if (env["GIT_ATTR_NOSYSTEM"] !== "1" && attributeReaders.has(command)) {
    const system = systemAttributesPath(env);

    if (system === undefined) {
      return undefined;
    }

    files.push(system);
  }

  return files;
};

const configStamp = (
  files: readonly string[]
): { key: string; hasAttributes: boolean } | undefined => {
  try {
    const [ignore, ...attributes] = files.map(configFileHash);

    return {
      key: JSON.stringify([ignore, ...attributes]),
      hasAttributes: attributes.some(Predicate.isNotUndefined),
    };
  } catch {
    // Let Git handle unreadable configuration files.
  }

  return undefined;
};

const canReplay = (options: ChildProcess.CommandOptions) =>
  (options.shell === undefined || options.shell === false) &&
  (options.stdin === undefined || options.stdin === "ignore") &&
  options.stdout === undefined &&
  options.stderr === undefined &&
  options.additionalFds === undefined &&
  !(options.detached === true);

const extractCacheableGit = (
  command: ChildProcess.Command,
  isTracked: (repo: string) => boolean
):
  | {
      key: string;
      configUnchanged: () => boolean;
      operands: readonly [string, string] | undefined;
      relocatable: boolean;
      repo: string;
      query: string | undefined;
      subcommand: string;
    }
  | undefined => {
  if (!ChildProcess.isStandardCommand(command) || command.command !== "git") {
    return undefined;
  }

  const { options, args } = command;

  if (!canReplay(options) || !args.every(Predicate.isString)) {
    return undefined;
  }

  const parsed = cacheableRepo(args);

  if (
    parsed === undefined ||
    !isTracked(parsed.repo) ||
    (options.cwd !== undefined && options.cwd !== parsed.repo)
  ) {
    return undefined;
  }

  const env = cacheableEnvironment(options);

  if (env === undefined) {
    return undefined;
  }

  const files = gitConfigFiles(env, parsed.subcommand);
  const config = files === undefined ? undefined : configStamp(files);

  if (files === undefined || config === undefined) {
    return undefined;
  }

  const gitEnv = Object.entries(env)
    .filter(([key, value]) => value !== undefined && key.startsWith("GIT_"))
    .toSorted(([a], [b]) => a.localeCompare(b));

  const normalizedArgs = [...args];

  normalizedArgs[parsed.repoArg] = "";

  const { operands } = parsed;
  let relocatable = false;

  if (operands !== undefined) {
    normalizedArgs.length -= 2;
    // Stats abbreviate paths jointly, and Git can quote other unusual paths.
    // Attributes can also change the patch itself based on an operand's name.
    // Keep those results cacheable under their exact argv instead.
    relocatable =
      !normalizedArgs.includes("--stat") &&
      !config.hasAttributes &&
      operands[0] !== operands[1] &&
      operands.every(
        (operand) =>
          /^\/[\w./-]+$/u.test(operand) && path.normalize(operand) === operand
      );
  }

  const query =
    args.length === parsed.commandArg + 2 && parsed.subcommand === "rev-parse"
      ? args[parsed.commandArg + 1]
      : undefined;

  return {
    key: JSON.stringify([
      normalizedArgs,
      { ...options, cwd: undefined, env: undefined },
      gitEnv,
      config.key,
    ]),
    configUnchanged: () => configStamp(files)?.key === config.key,
    operands,
    relocatable,
    repo: parsed.repo,
    query,
    subcommand: parsed.subcommand,
  };
};

type GitRead = NonNullable<ReturnType<typeof extractCacheableGit>>;

const shareable = (
  result: CachedResult,
  info: GitRead,
  operands: DiffOperands | undefined
): StoredEntry | undefined => {
  if (operands !== undefined) {
    return { kind: "no-index", operands, ...result };
  }

  const stdout = Buffer.from(result.stdout);
  const stderr = Buffer.from(result.stderr);
  const { exitCode } = result;
  const { repo } = info;

  if (stderr.length === 0) {
    if (
      info.query === "--show-toplevel" &&
      stdout.equals(Buffer.from(`${repo}\n`))
    ) {
      return { kind: "repo-line", exitCode };
    }

    if (
      info.query === "--absolute-git-dir" &&
      stdout.equals(Buffer.from(`${repo}/.git\n`))
    ) {
      return { kind: "git-dir-line", exitCode };
    }
  }

  // Worktree listings can C-quote the path (including its basename).
  const basename = path.basename(repo);

  return info.subcommand === "worktree" ||
    [repo, basename].some(
      (part) => stdout.includes(part) || stderr.includes(part)
    )
    ? undefined
    : { kind: "verbatim", ...result };
};

const relocateDiff = (
  stdout: Uint8Array,
  source: DiffOperands,
  target: DiffOperands
) => {
  const bytes = Buffer.from(stdout);
  const hunk = bytes.indexOf("\n@@ ");
  const headerEnd = hunk === -1 ? bytes.length : hunk + 1;
  const paths = new Map<string, string>();

  for (const [index, old] of source.entries()) {
    const next = target[index];

    if (next !== undefined) {
      for (const spelling of ["real", "raw"] as const) {
        paths.set(old[spelling], next[spelling]);
        paths.set(`a${old[spelling]}`, `a${next[spelling]}`);
        paths.set(`b${old[spelling]}`, `b${next[spelling]}`);
      }
    }
  }

  // Rewrite whole path fields before the first hunk. Hunk bytes can contain
  // literal copies of the paths, so never decode or substitute in the body.
  const header = bytes.subarray(0, headerEnd).toString("latin1");

  return Buffer.concat([
    Buffer.from(
      header.replaceAll(/[^ \t\n\0]+/gu, (field) => paths.get(field) ?? field),
      "latin1"
    ),
    bytes.subarray(headerEnd),
  ]);
};

const sameOperands = (a: DiffOperands, b: DiffOperands) =>
  a[0].raw === b[0].raw &&
  a[1].raw === b[1].raw &&
  a[0].real === b[0].real &&
  a[1].real === b[1].real;

const replayStored = (
  entry: StoredEntry,
  info: GitRead,
  operands: DiffOperands | undefined
) => {
  if (entry.kind === "verbatim") {
    return replay(entry);
  }

  if (entry.kind === "no-index") {
    if (operands === undefined || sameOperands(operands, entry.operands)) {
      return replay(entry);
    }

    return makeCachedHandle(
      relocateDiff(entry.stdout, entry.operands, operands),
      emptyBytes,
      entry.exitCode
    );
  }

  const { repo } = info;
  const line = entry.kind === "repo-line" ? repo : `${repo}/.git`;

  return makeCachedHandle(
    encoder.encode(`${line}\n`),
    emptyBytes,
    entry.exitCode
  );
};

// The runner owns the directory and its lifetime. Disk I/O is optional: a
// missing directory, incomplete record, or failed write is a cache miss.
const cacheFile = (key: string) => {
  const dir = process.env["DIRECTORATE_GIT_CACHE_DIR"];

  return dir === undefined
    ? undefined
    : path.join(
        dir,
        `${new Bun.CryptoHasher("sha256").update(`git-cache-v2\0${key}`).digest("hex")}.bin`
      );
};

const readStored = (file: string | undefined): StoredEntry | undefined => {
  if (file === undefined) {
    return undefined;
  }

  try {
    const bytes = readFileSync(file);
    const exitCode = ChildProcessSpawner.ExitCode(0);

    if (bytes.length === 1 && bytes[0] === 1) {
      return { kind: "repo-line", exitCode };
    }

    if (bytes.length === 1 && bytes[0] === 2) {
      return { kind: "git-dir-line", exitCode };
    }

    if (
      (bytes[0] === 0 || bytes[0] === 3 || bytes[0] === 4) &&
      bytes.length >= 5
    ) {
      const stderrEnd = 5 + bytes.readUInt32BE(1);

      if (stderrEnd <= bytes.length) {
        const payload = bytes.subarray(5, stderrEnd);
        const stdout = bytes.subarray(stderrEnd);

        if (bytes[0] !== 0) {
          const [first, firstReal, second, secondReal, extra] = payload
            .toString()
            .split("\0");

          if (
            first !== undefined &&
            firstReal !== undefined &&
            second !== undefined &&
            secondReal !== undefined &&
            extra === undefined
          ) {
            return {
              kind: "no-index",
              operands: [
                { raw: first, real: firstReal },
                { raw: second, real: secondReal },
              ],
              exitCode: ChildProcessSpawner.ExitCode(bytes[0] === 3 ? 0 : 1),
              stderr: emptyBytes,
              stdout,
            };
          }

          return undefined;
        }

        return {
          kind: "verbatim",
          exitCode,
          stderr: payload,
          stdout,
        };
      }
    }
  } catch {
    // A process must still be able to run Git when the cache is unavailable.
  }

  return undefined;
};

const writeStored = (file: string | undefined, entry: StoredEntry) => {
  if (file === undefined) {
    return;
  }

  const temp = `${file}.${Bun.randomUUIDv7()}.tmp`;

  try {
    mkdirSync(path.dirname(file), { recursive: true });

    if (entry.kind === "verbatim" || entry.kind === "no-index") {
      const payload =
        entry.kind === "verbatim"
          ? entry.stderr
          : Buffer.from(
              entry.operands.flatMap(({ raw, real }) => [raw, real]).join("\0")
            );

      const header = Buffer.alloc(5);

      if (entry.kind === "no-index") {
        header[0] = entry.exitCode === 0 ? 3 : 4;
      }

      header.writeUInt32BE(payload.length, 1);
      writeFileSync(temp, Buffer.concat([header, payload, entry.stdout]));
    } else {
      writeFileSync(temp, Buffer.of(entry.kind === "repo-line" ? 1 : 2));
    }

    renameSync(temp, file);
  } catch {
    try {
      rmSync(temp, { force: true });
    } catch {
      // The runner removes its cache directory at the end of the run.
    }
  }
};

const runAndCache = (
  spawn: ReturnType<
    ChildProcessSpawner.ChildProcessSpawner["Service"]["spawn"]
  >,
  info: GitRead,
  local: LocalResults
) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* readOrFill() {
      const stamp = contentStamp(info.repo);

      if (stamp === undefined) {
        return yield* restore(spawn);
      }

      const diff =
        info.operands === undefined
          ? undefined
          : operandStamp(info.repo, info.operands);

      if (info.operands !== undefined && diff === undefined) {
        return yield* restore(spawn);
      }

      const operands = diff?.operands;

      const relocatable =
        info.relocatable &&
        !stamp.hasAttributes &&
        operands !== undefined &&
        canRelocateOperands(operands);

      const key =
        diff === undefined
          ? `${stamp.key}\0${info.key}`
          : `no-index\0${info.key}\0${relocatable ? stamp.configKey : stamp.key}\0${diff.key}\0${relocatable ? "" : JSON.stringify(operands)}`;

      // Worktree diffs can refresh the index even with optional locks disabled.
      const unchanged = () => {
        if (
          contentStamp(info.repo)?.key !== stamp.key ||
          !info.configUnchanged()
        ) {
          return false;
        }

        if (diff === undefined || info.operands === undefined) {
          return true;
        }

        const current = operandStamp(info.repo, info.operands);

        return (
          current?.key === diff.key &&
          sameOperands(current.operands, diff.operands)
        );
      };

      const own = local.get(key);

      if (own !== undefined) {
        return replay(own);
      }

      const existing = sharedResults.get(key);

      if (existing !== undefined) {
        const waiting = !Deferred.isDoneUnsafe(existing);
        const result = yield* restore(Deferred.await(existing));

        if (waiting && !unchanged()) {
          return yield* restore(spawn);
        }

        if (result !== undefined) {
          return replayStored(result, info, operands);
        }

        const recorded = local.get(key);

        if (recorded === undefined) {
          return yield* restore(spawn);
        }

        return replay(recorded);
      }

      const file = cacheFile(key);
      const stored = readStored(file);
      const pending = Deferred.makeUnsafe<StoredEntry | undefined>();
      sharedResults.set(key, pending);

      if (stored !== undefined) {
        yield* Deferred.succeed(pending, stored);

        return replayStored(stored, info, operands);
      }

      const collect = Effect.gen(function* collectProcessOutput() {
        const handle = yield* spawn;

        return yield* Effect.all(
          {
            exitCode: handle.exitCode,
            stderr: collectBytes(handle.stderr),
            stdout: collectBytes(handle.stdout),
          },
          { concurrency: 3 }
        );
      }).pipe(Effect.scoped);

      const result = yield* restore(collect).pipe(
        Effect.onExit((exit) => {
          let ready: StoredEntry | undefined;

          if (
            Exit.isSuccess(exit) &&
            (operands === undefined
              ? exit.value.exitCode === 0
              : exit.value.stderr.length === 0 &&
                (exit.value.exitCode === 0 || exit.value.exitCode === 1)) &&
            unchanged()
          ) {
            ready = shareable(exit.value, info, operands);

            if (ready === undefined) {
              local.set(key, exit.value);
            } else {
              writeStored(file, ready);
            }
          }

          if (ready === undefined) {
            sharedResults.delete(key);
          }

          // The producer keeps its own failure or interruption. Waiters retry
          // through their own native process instead of inheriting that cause.
          return Deferred.succeed(pending, ready);
        })
      );

      return replay(result);
    })
  );

const nativeSpawnerLayer = NodeChildProcessSpawner.layer.pipe(
  Layer.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer))
);

/**
 * Reuses results for repeated reads of repository contents, even when the
 * caller cycles through distinct states and later returns to an earlier one.
 */
export const fixtureGitSpawnerLayer = (repoDir: string) => {
  if (process.env["DIRECTORATE_NATIVE_GIT"] === "1") {
    return nativeSpawnerLayer;
  }

  const repo = path.resolve(repoDir);
  const local: LocalResults = new Map();

  return Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.gen(function* makeVersionedSpawner() {
      const native = yield* ChildProcessSpawner.ChildProcessSpawner;

      return ChildProcessSpawner.make((command) =>
        Effect.suspend(() => {
          const spawn = native.spawn(command);
          const info = extractCacheableGit(command, (dir) => dir === repo);

          if (info === undefined) {
            return spawn;
          }

          return runAndCache(spawn, info, local);
        })
      );
    })
  ).pipe(Layer.provide(nativeSpawnerLayer));
};

/** Memoizes native output for the current content of a tracked fixture copy. */
export const trackedGitSpawnerLayer = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  Effect.gen(function* makeTrackedSpawner() {
    const native = yield* ChildProcessSpawner.ChildProcessSpawner;

    return ChildProcessSpawner.make((command) =>
      Effect.suspend(() => {
        const spawn = native.spawn(command);

        if (process.env["DIRECTORATE_NATIVE_GIT"] === "1") {
          return spawn;
        }

        const info = extractCacheableGit(command, (repo) =>
          trackedCopies.has(repo)
        );

        if (info === undefined) {
          return spawn;
        }

        const local = trackedCopies.get(info.repo);

        if (local === undefined) {
          return spawn;
        }

        return runAndCache(spawn, info, local);
      })
    );
  })
);

export const cachedGitSpawnerLayer = trackedGitSpawnerLayer.pipe(
  Layer.provide(nativeSpawnerLayer)
);

export interface FakeCommandResponse {
  readonly exitCode?: number;
  readonly stderr?: string | Uint8Array;
  readonly stdout?: string | Uint8Array;
}

const encoder = new TextEncoder();
const emptyBytes = new Uint8Array(0);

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
