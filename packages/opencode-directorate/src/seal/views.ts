import { Effect, FileSystem, Option, Path, Schema } from "effect";

import { inScope, isSecret, scopeOf } from "#exclusions.ts";
import {
  GitCommands,
  IO_CONCURRENCY,
  isDeletedSignature,
  isDirectory,
} from "#platform/platform.ts";
import { CaptureArtifacts } from "#records/records.ts";
import {
  fromSecrets,
  inDependencyDir,
  insideRoot,
  installed,
  isWithheld,
  NotInSeal,
} from "#seal/content.ts";
import { storesBytes } from "#seal/images.ts";
import { clip, fitting } from "#seal/page-budget.ts";
import type { Seal } from "#seal/record.ts";

export { readLines } from "#seal/file-page.ts";

export { history, HistoryKindSchema, InvalidRead } from "#seal/history.ts";

export { renderRegions } from "#seal/region-page.ts";

const GrepSearchSchema = Schema.Struct({
  fixed: Schema.optional(Schema.Boolean),
  ignoreCase: Schema.optional(Schema.Boolean),
  paths: Schema.optional(Schema.Array(Schema.String)),
});

export const grepSealed = Effect.fn("Directorate.grepSealed")(
  function* grepSealed(
    seal: Seal,
    pattern: string,
    opts: typeof GrepSearchSchema.Type = {}
  ) {
    const scope = scopeOf(opts.paths) ?? [];
    const translate = !(opts.fixed === true) && /\\\|/u.test(pattern);
    const git = yield* GitCommands;
    const store = yield* CaptureArtifacts;
    const copied = fromSecrets(seal);
    const revision = seal.pinsCommit ? seal.headSha : seal.baseSha;
    const snapshot = seal.sigs ?? {};
    const indexed = seal.target.fromIndex ? (seal.baseSigs ?? {}) : {};

    const search = (
      directory: string,
      accepts: (file: string) => boolean,
      rev?: string
    ) => {
      const indexArgs = rev !== undefined && rev !== "" ? [] : ["--no-index"];
      const caseArgs = opts.ignoreCase === true ? ["-i"] : [];
      const revisionArgs = rev !== undefined && rev !== "" ? [rev] : [];

      return git

        .run(
          directory,
          [
            "grep",
            "-n",
            "--null",
            "-I",
            "--no-color",
            "--no-textconv",
            ...indexArgs,
            opts.fixed === true ? "-F" : "-E",
            ...caseArgs,
            "-e",
            translate ? pattern.replaceAll("\\|", "|") : pattern,
            ...revisionArgs,
            "--",
            ...scope,
          ],
          [0, 1]
        )
        .pipe(
          Effect.map((out) =>
            out
              .split("\n")
              .filter(Boolean)
              .flatMap((row) => {
                const [name = "", line = "", ...text] = row.split("\0");

                const file =
                  rev !== undefined && rev !== ""
                    ? name.slice(rev.length + 1)
                    : name;

                if (!accepts(file)) {
                  return [];
                }

                return isWithheld(seal, file, "new", copied)
                  ? []
                  : [clip(`${file}:${line}:${text.join("\0")}`, 300)];
              })
          )
        );
    };

    const inSnapshot = (p: string) => Object.hasOwn(snapshot, p);
    const inIndex = (p: string) => Object.hasOwn(indexed, p);

    const snapshotSearches = Object.keys(snapshot).length
      ? [search(store.snapDir(seal), inSnapshot)]
      : [];

    const baseSearches = Object.entries(indexed).some(([path, sig]) =>
      storesBytes(path, sig)
    )
      ? [search(store.baseDir(seal), (p) => inIndex(p) && !inSnapshot(p))]
      : [];

    const results = yield* Effect.all(
      [
        search(seal.repo, (p) => !inSnapshot(p) && !inIndex(p), revision),
        ...snapshotSearches,
        ...baseSearches,
      ],
      { concurrency: 3 }
    );

    const rows = results.flat();
    const shown = rows.slice(0, Math.min(300, fitting(rows)));

    const image = seal.pinsCommit
      ? `head ${revision.slice(0, 10)}`
      : `sealed ${seal.pinsIndex ? "index" : "working tree"}`;

    return `searched ${image} · ${rows.length} matches${translate ? " · translated \\| to | (patterns are extended regex)" : ""}\n${shown.join("\n")}${rows.length > shown.length ? `\n… ${rows.length - shown.length} more; narrow the pattern or paths` : ""}`;
  }
);

const listInstalledDirectoryLevel = Effect.fn("Directorate.listInstalled")(
  function* listInstalled(seal: Seal, dir: string) {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const { abs, rel, missing, root } = yield* installed(seal, dir);

    const names = (yield* fs.readDirectory(abs).pipe(
      Effect.catchReason("PlatformError", "NotFound", () =>
        Effect.fail(new NotInSeal({ message: missing }))
      ),
      Effect.catchReason("PlatformError", "BadResource", () =>
        Effect.fail(new NotInSeal({ message: `${dir} is not a directory` }))
      )
    )).toSorted();

    const rows = yield* Effect.forEach(
      names,
      Effect.fnUntraced(function* rows(name) {
        const entry = paths.join(abs, name);

        if (isSecret(`${rel}/${name}`)) {
          return `${name}  (withheld)`;
        }

        const info = Option.getOrUndefined(
          yield* Effect.option(fs.stat(entry))
        );

        const link = Option.getOrUndefined(
          yield* Effect.option(fs.readLink(entry))
        );

        const shown = `${name}${isDirectory(info?.type) ? "/" : ""}`;

        if (link === undefined) {
          return shown;
        }

        const target = Option.getOrUndefined(
          yield* Effect.option(fs.realPath(entry))
        );

        const linkTarget =
          target === undefined
            ? "(broken link)"
            : Option.getOrElse(
                insideRoot(paths, root, target),
                () => "(outside the repository)"
              );

        return `${shown} -> ${linkTarget}`;
      }),
      { concurrency: IO_CONCURRENCY }
    );

    const shown = rows.slice(0, fitting(rows));

    return `${names.length} entries in ${dir}${rel === dir ? "" : ` (resolves to ${rel})`} · installed dependency directory on disk, not part of the sealed change; one level\n${shown.join("\n")}${rows.length > shown.length ? `\n… ${rows.length - shown.length} more; list a subdirectory` : ""}`;
  }
);

export const listFiles = Effect.fn("Directorate.listFiles")(function* listFiles(
  seal: Seal,
  dir?: string
) {
  const git = yield* GitCommands;

  const scope =
    scopeOf(dir !== undefined && dir !== "" ? [dir] : undefined) ?? [];

  const filesAtRevision = (rev: string) =>
    git
      .run(seal.repo, [
        "ls-tree",
        "-r",
        "-z",
        "--name-only",
        rev,
        "--",
        ...scope,
      ])
      .pipe(Effect.map((out) => out.split("\0").filter(Boolean)));

  const gone = new Set(seal.deleted);

  const indexed = seal.target.fromIndex
    ? Object.entries(seal.baseSigs ?? {})
    : [];

  for (const [path, sig] of indexed) {
    if (isDeletedSignature(sig) && !Object.hasOwn(seal.sigs ?? {}, path)) {
      gone.add(path);
    }
  }

  const names = seal.pinsCommit
    ? yield* filesAtRevision(seal.headSha)
    : [
        ...new Set([
          ...(yield* filesAtRevision(seal.baseSha)),
          ...indexed.map(([path]) => path),
          ...Object.entries(seal.sigs ?? {}).flatMap(([p, sig]) =>
            isDeletedSignature(sig) ? [] : [p]
          ),
          ...seal.files.flatMap((f) => (f.isDeleted ? [] : [f.path])),
        ]),
      ]
        .filter((p) => inScope(p, scope) && !gone.has(p))
        .toSorted();

  if (
    !names.length &&
    dir !== undefined &&
    dir !== "" &&
    inDependencyDir(dir)
  ) {
    return yield* listInstalledDirectoryLevel(seal, dir);
  }

  const copied = fromSecrets(seal);

  const marked = names.map((p) =>
    isWithheld(seal, p, "new", copied) ? `${p}  (withheld)` : p
  );

  const shown = marked.slice(0, fitting(marked));

  return `${names.length} files${scope.length ? ` under ${scope.join(", ")}` : ""} at the seal\n${shown.join("\n")}${marked.length > shown.length ? `\n… ${marked.length - shown.length} more; pass a directory` : ""}`;
});
