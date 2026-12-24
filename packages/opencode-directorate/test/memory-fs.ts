// Minimal in-memory Effect FileSystem for behavioral property suites that do not test OS filesystem crash semantics.
import {
  ByteSize,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Schema,
} from "effect";
import { systemError } from "effect/PlatformError";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface Entry {
  readonly data: Uint8Array;
  readonly ino: bigint;
  readonly mtime: number;
}

const NotFoundArgs = Schema.TaggedStruct("NotFound", {
  method: Schema.String,
  module: Schema.String,
  pathOrDescriptor: Schema.String,
});

const AlreadyExistsArgs = Schema.TaggedStruct("AlreadyExists", {
  method: Schema.String,
  module: Schema.String,
  pathOrDescriptor: Schema.String,
});

const notFound = (method: string, pathOrDescriptor: string) =>
  Effect.fail(
    systemError(
      NotFoundArgs.make({ method, module: "FileSystem", pathOrDescriptor })
    )
  );

const alreadyExists = (method: string, pathOrDescriptor: string) =>
  Effect.fail(
    systemError(
      AlreadyExistsArgs.make({ method, module: "FileSystem", pathOrDescriptor })
    )
  );

const infoOf = (
  type: FileSystem.File.Type,
  size: number,
  mtime: number,
  ino: bigint
): FileSystem.File.Info => ({
  atime: Option.some(new Date(mtime)),
  birthtime: Option.some(new Date(mtime)),
  blksize: Option.none(),
  blocks: Option.none(),
  dev: 0n,
  gid: Option.none(),
  ino: Option.some(ino),
  mode: type === "Directory" ? 0o755 : 0o644,
  mtime: Option.some(new Date(mtime)),
  nlink: Option.some(1n),
  rdev: Option.none(),
  // SAFETY: FileSystem.File.Info["size"] is a branded bigint representing non-negative byte count.
  size: ByteSize.bytes(size),
  type,
  uid: Option.none(),
});

/** Fresh in-memory `FileSystem` layer: supports files, directories, atomic rename, stat, and scoped temp dirs. */
export const memoryFileSystemLayer: Layer.Layer<FileSystem.FileSystem> =
  Layer.fresh(
    Layer.effect(
      FileSystem.FileSystem,
      Effect.gen(function* makeMemoryFileSystem() {
        const path = yield* Path.Path;
        const normalize = (p: string) => path.resolve("/", p);
        const dirs = new Set<string>(["/", "/mem"]);
        const files = new Map<string, Entry>();
        let seq = 1n;
        let tick = 1_700_000_000_000;
        let tmpSeq = 0;

        const nextStamp = () => {
          seq += 1n;
          tick += 1;

          return { ino: seq, mtime: tick };
        };

        const ensureParentDirs = (dir: string) => {
          let cur = dir;

          while (!dirs.has(cur)) {
            dirs.add(cur);
            const parent = path.dirname(cur);

            if (parent === cur) {
              break;
            }

            cur = parent;
          }
        };

        const statImpl = (p: string) =>
          Effect.suspend(() => {
            const key = normalize(p);
            const file = files.get(key);

            if (file !== undefined) {
              return Effect.succeed(
                infoOf("File", file.data.byteLength, file.mtime, file.ino)
              );
            }

            if (dirs.has(key)) {
              return Effect.succeed(infoOf("Directory", 0, tick, 1n));
            }

            return notFound("stat", p);
          });

        const writeBytes = (
          p: string,
          data: Uint8Array,
          flag?: FileSystem.OpenFlag
        ) =>
          Effect.suspend(() => {
            const key = normalize(p);
            const parent = path.dirname(key);

            if (!dirs.has(parent)) {
              return notFound("writeFile", p);
            }

            if ((flag === "wx" || flag === "wx+") && files.has(key)) {
              return alreadyExists("writeFile", p);
            }

            const stamp = nextStamp();
            files.set(key, {
              data: new Uint8Array(data),
              ino: stamp.ino,
              mtime: stamp.mtime,
            });

            return Effect.void;
          });

        const removeImpl: FileSystem.FileSystem["remove"] = (p, options) =>
          Effect.suspend(() => {
            const key = normalize(p);

            if (files.delete(key)) {
              return Effect.void;
            }

            if (dirs.has(key)) {
              const prefix = `${key}/`;

              if (options?.recursive === true) {
                for (const f of files.keys()) {
                  if (f.startsWith(prefix)) {
                    files.delete(f);
                  }
                }

                for (const d of dirs) {
                  if (d === key || d.startsWith(prefix)) {
                    dirs.delete(d);
                  }
                }

                return Effect.void;
              }

              dirs.delete(key);

              return Effect.void;
            }

            return options?.force === true
              ? Effect.void
              : notFound("remove", p);
          });

        const makeTempDirectory: FileSystem.FileSystem["makeTempDirectory"] = (
          options
        ) =>
          Effect.sync(() => {
            tmpSeq += 1;

            const base =
              options?.directory !== undefined && options.directory !== ""
                ? normalize(options.directory)
                : "/mem";

            const dir = normalize(
              path.join(base, `${options?.prefix ?? "tmp-"}${tmpSeq}`)
            );

            ensureParentDirs(dir);

            return dir;
          });

        const makeTempFile: FileSystem.FileSystem["makeTempFile"] = (options) =>
          Effect.sync(() => {
            tmpSeq += 1;

            const base =
              options?.directory !== undefined && options.directory !== ""
                ? normalize(options.directory)
                : "/mem";

            ensureParentDirs(base);

            const filePath = normalize(
              path.join(
                base,
                `${options?.prefix ?? "tmp-"}${tmpSeq}${options?.suffix ?? ""}`
              )
            );

            const stamp = nextStamp();
            files.set(filePath, {
              data: new Uint8Array(0),
              ino: stamp.ino,
              mtime: stamp.mtime,
            });

            return filePath;
          });

        return FileSystem.makeNoop({
          copyFile: (fromPath, toPath) =>
            Effect.suspend(() => {
              const src = files.get(normalize(fromPath));

              if (src === undefined) {
                return notFound("copyFile", fromPath);
              }

              const to = normalize(toPath);

              if (!dirs.has(path.dirname(to))) {
                return notFound("copyFile", toPath);
              }

              const stamp = nextStamp();
              files.set(to, {
                data: new Uint8Array(src.data),
                ino: stamp.ino,
                mtime: stamp.mtime,
              });

              return Effect.void;
            }),
          exists: (p) =>
            Effect.sync(() => {
              const key = normalize(p);

              return files.has(key) || dirs.has(key);
            }),
          link: (fromPath, toPath) =>
            Effect.suspend(() => {
              const src = files.get(normalize(fromPath));

              if (src === undefined) {
                return notFound("link", fromPath);
              }

              const to = normalize(toPath);

              if (files.has(to) || dirs.has(to)) {
                return alreadyExists("link", toPath);
              }

              if (!dirs.has(path.dirname(to))) {
                return notFound("link", toPath);
              }

              files.set(to, src);

              return Effect.void;
            }),
          lstat: statImpl,
          makeDirectory: (p, options) =>
            Effect.suspend(() => {
              const key = normalize(p);

              if (dirs.has(key)) {
                return options?.recursive === true
                  ? Effect.void
                  : alreadyExists("makeDirectory", p);
              }

              if (options?.recursive === true) {
                ensureParentDirs(key);

                return Effect.void;
              }

              if (!dirs.has(path.dirname(key))) {
                return notFound("makeDirectory", p);
              }

              dirs.add(key);

              return Effect.void;
            }),
          makeTempDirectory,
          makeTempDirectoryScoped: (options) =>
            Effect.acquireRelease(makeTempDirectory(options), (dir) =>
              Effect.ignore(removeImpl(dir, { force: true, recursive: true }))
            ),
          makeTempFile,
          makeTempFileScoped: (options) =>
            Effect.acquireRelease(makeTempFile(options), (filePath) =>
              Effect.ignore(removeImpl(filePath, { force: true }))
            ),
          readDirectory: (p) =>
            Effect.suspend(() => {
              const key = normalize(p);

              if (!dirs.has(key)) {
                return notFound("readDirectory", p);
              }

              const prefix = key === "/" ? "/" : `${key}/`;
              const names = new Set<string>();

              for (const f of files.keys()) {
                if (f.startsWith(prefix)) {
                  const rest = f.slice(prefix.length);
                  const slash = rest.indexOf("/");
                  names.add(slash === -1 ? rest : rest.slice(0, slash));
                }
              }

              for (const d of dirs) {
                if (d !== key && d.startsWith(prefix)) {
                  const rest = d.slice(prefix.length);
                  const slash = rest.indexOf("/");
                  names.add(slash === -1 ? rest : rest.slice(0, slash));
                }
              }

              return Effect.succeed([...names]);
            }),
          readFile: (p) =>
            Effect.suspend(() => {
              const file = files.get(normalize(p));

              return file === undefined
                ? notFound("readFile", p)
                : Effect.succeed(new Uint8Array(file.data));
            }),
          readFileString: (p) =>
            Effect.suspend(() => {
              const file = files.get(normalize(p));

              return file === undefined
                ? notFound("readFileString", p)
                : Effect.succeed(decoder.decode(file.data));
            }),
          realPath: (p) =>
            Effect.suspend(() => {
              const key = normalize(p);

              return files.has(key) || dirs.has(key)
                ? Effect.succeed(key)
                : notFound("realPath", p);
            }),
          remove: removeImpl,
          rename: (oldPath, newPath) =>
            Effect.suspend(() => {
              const from = normalize(oldPath);
              const to = normalize(newPath);
              const file = files.get(from);

              if (file !== undefined) {
                if (!dirs.has(path.dirname(to))) {
                  return notFound("rename", newPath);
                }

                const stamp = nextStamp();
                files.delete(from);
                files.set(to, {
                  data: file.data,
                  ino: stamp.ino,
                  mtime: stamp.mtime,
                });

                return Effect.void;
              }

              return notFound("rename", oldPath);
            }),
          stat: statImpl,
          utimes: (p, _atime, mtime) =>
            Effect.suspend(() => {
              const key = normalize(p);
              const file = files.get(key);

              if (file === undefined) {
                return dirs.has(key) ? Effect.void : notFound("utimes", p);
              }

              const millis = Predicate.isNumber(mtime)
                ? mtime
                : mtime.getTime();

              files.set(key, { ...file, mtime: millis });

              return Effect.void;
            }),
          writeFile: (p, data, options) => writeBytes(p, data, options?.flag),
          writeFileString: (p, data, options) =>
            writeBytes(p, encoder.encode(data), options?.flag),
        });
      })
    ).pipe(Layer.provide(Path.layer))
  );
