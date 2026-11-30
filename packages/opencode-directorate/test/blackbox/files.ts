import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  Context,
  Effect,
  Option,
  PlatformError,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import type { FileSystem } from "effect";
import { Zip } from "effect/encoding";

import type { Recording, Roots } from "./recording.ts";

export const startTime = Date.parse("2026-01-01T00:00:00.000Z");

const worktreeRoot = (world: string) => path.join(world, "repo");
const stateRoot = (world: string) => path.join(world, "state");

export const exportCall = Context.Reference<number | null>(
  "oracle/exportCall",
  { defaultValue: () => null }
);

export const exportCommit = (step: number, file: string) =>
  `call:${step}:export:${file}`;

export const rootsOf = (): Roots => {
  const world = realpathSync(
    mkdtempSync(path.join(tmpdir(), "directorate-oracle-"))
  );

  return {
    home: path.join(world, "home"),
    repo: worktreeRoot(world),
    state: stateRoot(world),
    world,
  };
};

export const setup = ({ home, repo, state }: Roots) => {
  const env = {
    DIRECTORATE_SETTINGS: path.join(home, "settings.json"),
    DIRECTORATE_STATE_DIR: state,
    HOME: home,
    OPENCODE_CONFIG_DIR: path.join(home, ".opencode"),
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_STATE_HOME: path.join(home, "xdg-state"),
  };

  mkdirSync(path.join(repo, "src"), { recursive: true });

  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], {
      env: {
        GIT_AUTHOR_DATE: "2025-12-31T00:00:00Z",
        GIT_COMMITTER_DATE: "2025-12-31T00:00:00Z",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        HOME: env.HOME,
        PATH: process.env.PATH,
      },
      stdio: "pipe",
    });

  git("init", "-q", "-b", "main");
  git("config", "user.name", "Oracle");
  git("config", "user.email", "oracle@example.test");
  git("config", "core.autocrlf", "false");
  const file = path.join(repo, "src/a.ts");
  writeFileSync(file, "export const a = 1\n");
  writeFileSync(path.join(repo, "src/b.ts"), "export const b = 1\n");
  git("add", ".");
  git("commit", "-qm", "fixture");
  writeFileSync(file, "export const a = 2\n");

  return env;
};

const named = (root: string, file: string) => {
  const parts = path.relative(root, file).split(path.sep);

  return (
    parts[0] !== ".." &&
    !parts.some(
      (part) =>
        part === ".git" ||
        part.startsWith(".export-") ||
        part.startsWith(".directorate-write-") ||
        part.startsWith(".server.lease-") ||
        part.startsWith("server.lease.stale-")
    )
  );
};

const subjectOf = (root: string, file: string) =>
  /(?:^|[/\\])(?<seal>directorate-\d{14}-[\da-f]{6})(?=[/\\.-]|$)/u.exec(
    path.relative(root, file)
  )?.groups?.seal ?? file;

const contents = (bytes: Buffer) => {
  const text = bytes.toString("utf-8");

  return Buffer.from(text).equals(bytes)
    ? { text }
    : { base64: bytes.toString("base64") };
};

/** Include directories and repeated entries; neither ZIP timestamps nor compressed bytes are the contract. */
const archiveContents = (bytes: Buffer) =>
  Stream.make(bytes).pipe(
    Stream.pipeThroughChannel(Zip.decode()),
    Stream.mapEffect(({ body, header }) =>
      Stream.runCollect(body).pipe(
        Effect.map((chunks) => ({
          ...contents(Buffer.concat(chunks)),
          path: header.path,
          type: header.type,
        }))
      )
    ),
    Stream.runCollect,
    Effect.orDie
  );

const leaseFrom = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      token: Schema.String,
    })
  )
);

const filingFrom = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.String,
      reportedAt: Schema.String,
    })
  )
);

export const snapshot = (root: string, archives: Recording["archives"]) => {
  const walk = (directory: string): string[] =>
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      const file = path.join(directory, entry.name);

      if (!named(root, file)) {
        return [];
      }

      if (entry.isDirectory()) {
        return walk(file);
      }

      return entry.isFile() ? [file] : [];
    });

  return walk(root)
    .toSorted()
    .map((file) => {
      const archive = archives.get(file);

      return archive
        ? { archive, file }
        : { file, ...contents(readFileSync(file)) };
    });
};

export const recordingFs = (
  fs: FileSystem.FileSystem,
  root: string,
  trace: Recording,
  track: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
): FileSystem.FileSystem => {
  const record = <A>(
    action: string,
    file: string,
    value?: A,
    receipt?: string
  ) => {
    const subject = subjectOf(root, file);
    const lane = subject === file ? file : `review:${subject}`;
    trace.observe(
      "fs.write",
      lane,
      { action, file, value },
      receipt
        ? {
            causal: [{ key: receipt, phase: "commit" }],
          }
        : undefined
    );
  };

  const placed = new Map<string, number>();
  const tempDirectories = new Map<string, number>();
  const snapshots = new Map<string, Semaphore.Semaphore>();
  const worktreeReads = Semaphore.makeUnsafe(1);
  const worktree = worktreeRoot(root);
  const state = stateRoot(root);
  let exports = 0;

  const inside = (file: string) =>
    file === root || file.startsWith(`${root}${path.sep}`);

  const inWorktree = (file: string) =>
    file === worktree || file.startsWith(`${worktree}${path.sep}`);

  const orderedRead = <A, E>(file: string, effect: Effect.Effect<A, E>) =>
    track(inWorktree(file) ? worktreeReads.withPermit(effect) : effect);

  // Destination preparation and writes share a FIFO only inside one snapshot.
  const orderedSnapshot = <A, E>(file: string, effect: Effect.Effect<A, E>) => {
    const [seal, generation] = path.relative(state, file).split(path.sep);

    if (
      !seal ||
      subjectOf(state, file) !== seal ||
      !generation ||
      !/^snapshot(?:\.g\d+)?$/u.test(generation)
    ) {
      return track(effect);
    }

    const key = path.join(seal, generation);
    const queue = snapshots.get(key) ?? Semaphore.makeUnsafe(1);
    snapshots.set(key, queue);

    return track(queue.withPermit(effect));
  };

  const scopedTempDirectory = (parent: string, prefix: string) => {
    const allocate = (): Effect.Effect<string, PlatformError.PlatformError> =>
      Effect.suspend(() => {
        const serial = (tempDirectories.get(parent) ?? 0) + 1;
        tempDirectories.set(parent, serial);

        const directory = path.join(
          parent,
          `${prefix}${serial.toString(36).padStart(6, "0")}`
        );

        if (!directory.startsWith(`${parent}${path.sep}`)) {
          return Effect.fail(
            PlatformError.badArgument({
              description: "temporary directory prefix escapes its parent",
              method: "makeTempDirectoryScoped",
              module: "FileSystem",
            })
          );
        }

        return track(fs.makeDirectory(directory, { mode: 0o700 })).pipe(
          Effect.as(directory),
          Effect.catchReason("PlatformError", "AlreadyExists", allocate)
        );
      });

    return Effect.acquireRelease(allocate(), (owned) =>
      track(fs.remove(owned, { force: true, recursive: true })).pipe(
        Effect.orDie
      )
    );
  };

  const scopedTempFile = (parent: string, prefix: string, suffix: string) =>
    Effect.gen(function* createScopedTempFile() {
      const directory = yield* scopedTempDirectory(parent, prefix);
      const file = path.join(directory, `000000000000${suffix}`);

      if (path.dirname(file) !== directory) {
        return yield* PlatformError.badArgument({
          description:
            "temporary file suffix must keep the file in its scope directory",
          method: "makeTempFileScoped",
          module: "FileSystem",
        });
      }

      // The native allocator does not record its initial empty file.
      yield* track(fs.writeFile(file, new Uint8Array(0), { flag: "wx" }));

      return file;
    });

  const replaced = (action: string, file: string) =>
    Effect.gen(function* observeReplacement() {
      if (named(root, file)) {
        const bytes = readFileSync(file);

        if (path.basename(file) === "server.lease" && action === "link") {
          const { token } = leaseFrom(bytes.toString("utf-8"));
          const generation = placed.get(file) ?? 0;
          placed.set(file, generation + 1);
          trace.fresh(
            "lease-token",
            token,
            `lease:${path.relative(root, file)}:${generation}`
          );
        }

        if (path.basename(file) === "seal.json") {
          const filing = filingFrom(bytes.toString("utf-8"));

          if (Option.isSome(filing)) {
            const { id, reportedAt } = filing.value;
            trace.filings.set(id, { at: reportedAt, seal: id });
          }
        }

        if (file.endsWith(".zip")) {
          const archive = yield* archiveContents(bytes);
          trace.archives.set(file, archive);
          const call = yield* exportCall;
          record(
            action,
            file,
            { archive },
            call === null ? undefined : exportCommit(call, file)
          );
        } else {
          record(action, file, contents(bytes));
        }
      }
    });

  return {
    ...fs,
    copyFile: (...args) => track(fs.copyFile(...args)),
    exists: (...args) => track(fs.exists(...args)),
    link: (from, to) =>
      track(fs.link(from, to).pipe(Effect.tap(() => replaced("link", to)))),
    lstat: (file) =>
      inWorktree(file)
        ? orderedRead(file, fs.lstat(file))
        : orderedSnapshot(file, fs.lstat(file)),
    makeDirectory: (file, options) =>
      orderedSnapshot(file, fs.makeDirectory(file, options)),
    makeTempDirectoryScoped: (options) => {
      if (options?.prefix === ".directorate-settings-" && options.directory) {
        const parent = path.resolve(options.directory);

        if (inside(parent)) {
          return scopedTempDirectory(parent, options.prefix);
        }
      }

      if (options?.prefix !== ".export-" || !options.directory) {
        return track(fs.makeTempDirectoryScoped(options));
      }

      const stage = path.join(
        options.directory,
        `.export-oracle-${(exports += 1)}`
      );

      return Effect.acquireRelease(
        track(fs.makeDirectory(stage, { mode: 0o700 })).pipe(Effect.as(stage)),
        (file) =>
          track(fs.remove(file, { force: true, recursive: true })).pipe(
            Effect.orDie
          )
      );
    },
    makeTempFileScoped: (options) => {
      const parent = options?.directory
        ? path.resolve(options.directory)
        : undefined;

      return parent && inside(parent)
        ? scopedTempFile(parent, options?.prefix ?? "", options?.suffix ?? "")
        : track(fs.makeTempFileScoped(options));
    },
    readDirectory: (...args) => track(fs.readDirectory(...args)),
    readFile: (file) => orderedRead(file, fs.readFile(file)),
    readFileString: (file, options) =>
      track(
        fs.readFileString(file, options).pipe(
          Effect.tap((text) =>
            Effect.sync(() => {
              if (file.startsWith(`${root}${path.sep}`) && named(root, file)) {
                trace.observe("fs.read", subjectOf(root, file), { file, text });
              }
            })
          )
        )
      ),
    readLink: (file) => orderedRead(file, fs.readLink(file)),
    realPath: (...args) => track(fs.realPath(...args)),
    remove: (file, options) =>
      orderedSnapshot(
        file,
        named(root, file)
          ? Effect.sync(() => existsSync(file)).pipe(
              Effect.flatMap((existed) =>
                fs.remove(file, options).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      if (existed) {
                        record("remove", file);
                      }
                    })
                  )
                )
              )
            )
          : fs.remove(file, options)
      ),
    rename: (from, to) =>
      track(fs.rename(from, to).pipe(Effect.tap(() => replaced("rename", to)))),
    stat: (...args) => track(fs.stat(...args)),
    utimes: (file, accessed, modified) =>
      track(
        fs.utimes(file, accessed, modified).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (named(root, file)) {
                record("utimes", file, { modified });
              }
            })
          )
        )
      ),
    writeFile: (file, data, options) =>
      orderedSnapshot(
        file,
        fs.writeFile(file, data, options).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (named(root, file)) {
                record("write", file, contents(Buffer.from(data)));
              }
            })
          )
        )
      ),
    writeFileString: (file, text, options) =>
      track(
        fs.writeFileString(file, text, options).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (named(root, file)) {
                record("write", file, { text });
              }
            })
          )
        )
      ),
  };
};
