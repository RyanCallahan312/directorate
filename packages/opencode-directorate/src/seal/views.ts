import { Effect, FileSystem, Option, Path, Schema } from "effect";

import { inScope, isSecret, scopeOf } from "../exclusions.ts";
import {
  GitCommands,
  IO_CONCURRENCY,
  isDeletedSignature,
  isDirectory,
} from "../platform/platform.ts";
import {
  fromSecrets,
  inDependencyDir,
  insideRoot,
  installed,
  isWithheld,
  NotInSeal,
} from "./content.ts";
import { clip, fitting } from "./page-budget.ts";
import type { Seal } from "./record.ts";

export { readLines } from "./file-page.ts";

export { history, HistoryKindSchema, InvalidRead } from "./history.ts";

export { OUTPUT_MAX_BYTES, OUTPUT_MAX_LINES } from "./page-budget.ts";

export { pageRegions, renderRegions } from "./region-page.ts";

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
    const translate = !opts.fixed && /\\\|/u.test(pattern);
    const commit = seal.pinsCommit;

    const args = [
      "grep",
      "-n",
      "--null",
      "-I",
      "--no-color",
      "--no-textconv",
      opts.fixed ? "-F" : "-E",
      ...(opts.ignoreCase ? ["-i"] : []),
      "-e",
      translate ? pattern.replaceAll("\\|", "|") : pattern,
      commit ? seal.headSha : "--untracked",
      "--",
      ...scope,
    ];

    const out = yield* (yield* GitCommands).run(seal.repo, args, [0, 1]);
    const copied = fromSecrets(seal);

    const rows = out
      .split("\n")
      .filter(Boolean)
      .flatMap((l) => {
        const [name = "", line = "", ...text] = l.split("\0");
        const file = commit ? name.slice(seal.headSha.length + 1) : name;

        return isWithheld(seal, file, "new", copied)
          ? []
          : [clip(`${file}:${line}:${text.join("\0")}`, 300)];
      });

    const shown = rows.slice(0, Math.min(300, fitting(rows)));

    return `${commit ? `searched head ${seal.headSha.slice(0, 10)}` : "searched the live working tree (equals the seal unless files changed since; confirm deciding lines with directorate_read)"} · ${rows.length} matches${translate ? " · translated \\| to | (patterns are extended regex)" : ""}\n${shown.join("\n")}${rows.length > shown.length ? `\n… ${rows.length - shown.length} more; narrow the pattern or paths` : ""}`;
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
  const scope = scopeOf(dir ? [dir] : undefined) ?? [];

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

  const names = seal.pinsCommit
    ? yield* filesAtRevision(seal.headSha)
    : [
        ...new Set([
          ...(yield* filesAtRevision(seal.baseSha)),
          ...Object.entries(seal.sigs ?? {}).flatMap(([p, sig]) =>
            isDeletedSignature(sig) ? [] : [p]
          ),
          ...seal.files.flatMap((f) => (f.isDeleted ? [] : [f.path])),
        ]),
      ]
        .filter((p) => inScope(p, scope) && !gone.has(p))
        .toSorted();

  if (!names.length && dir && inDependencyDir(dir)) {
    return yield* listInstalledDirectoryLevel(seal, dir);
  }

  const copied = fromSecrets(seal);

  const marked = names.map((p) =>
    isWithheld(seal, p, "new", copied) ? `${p}  (withheld)` : p
  );

  const shown = marked.slice(0, fitting(marked));

  return `${names.length} files${scope.length ? ` under ${scope.join(", ")}` : ""} at the seal\n${shown.join("\n")}${marked.length > shown.length ? `\n… ${marked.length - shown.length} more; pass a directory` : ""}`;
});
