import { Bytes, Effect, FileSystem, Path, Schema } from "effect";

import { exclusionReason } from "../exclusions.ts";
import { GitCommands, Worktree } from "../platform/platform.ts";
import type { LiveEntry } from "../platform/platform.ts";
import { shown } from "./diff.ts";
import type { Piece } from "./raw-diff.ts";

const rewriteDiffHeader = (line: string, from: string, to: string): string => {
  if (line.startsWith("--- ")) {
    return `--- ${from}`;
  }

  if (line.startsWith("+++ ")) {
    return `+++ ${to}`;
  }

  if (line.startsWith("Binary files ")) {
    return `Binary files ${from} and ${to} differ`;
  }

  return line;
};

const diffModeLines = (
  oldMode: string | undefined,
  newMode: string | undefined
): string[] => {
  if (newMode === undefined) {
    return oldMode === undefined ? [] : [`deleted file mode ${oldMode}`];
  }

  if (oldMode === undefined) {
    return [`new file mode ${newMode}`];
  }

  return oldMode === newMode
    ? []
    : [`old mode ${oldMode}`, `new mode ${newMode}`];
};

/** A path's bytes and git mode on one side of a change; a captured symlink also keeps its bare link target. */
class Version extends Schema.Class<Version, { readonly brand: unique symbol }>(
  "directorate/Version"
)({
  buf: Schema.Uint8Array,
  linkTarget: Schema.optional(Schema.Uint8Array),
  mode: Schema.String,
}) {
  /** Whether `now` matches this base version; a base symlink's blob is its bare link target. */
  matches(now: Version) {
    return (
      this.mode === now.mode &&
      Bytes.Equivalence(this.buf, now.linkTarget ?? now.buf)
    );
  }
}

/** Whether two versions, either of which may be absent, match. */
const sameVersion = (old: Version | undefined, now: Version | undefined) =>
  old === undefined || now === undefined ? old === now : old.matches(now);

/** A path's git mode at the base, without reading it, or undefined when the base has no such entry. */
const baseMode = Effect.fnUntraced(function* baseMode(
  repo: string,
  base: string,
  path: string
) {
  const out = yield* (yield* GitCommands).run(repo, [
    "ls-tree",
    "-z",
    base,
    "--",
    path,
  ]);

  return out.split(" ", 1)[0] || undefined;
});

/** A path's version at the base, or undefined when the base has no such blob (a submodule has none). */
const baseVersion = Effect.fnUntraced(function* baseVersion(
  repo: string,
  base: string,
  path: string
) {
  const mode = yield* baseMode(repo, base, path);

  const buf =
    mode === undefined
      ? undefined
      : yield* (yield* GitCommands).blob(repo, base, path);

  return mode === undefined || buf === undefined
    ? undefined
    : Version.make({ buf, mode });
});

/**
 * One path's patch from `old` to `now`, either of which may be absent, or undefined when they match. It diffs the captured
 * bytes, not the live path, so a symlink stays its link text.
 */
const versionPatch = Effect.fn("Directorate.versionPatch")(
  function* versionPatch(
    repo: string,
    path: string,
    old: Version | undefined,
    now: Version | undefined
  ) {
    if (sameVersion(old, now)) {
      return;
    }

    const git = yield* GitCommands;
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;

    const scratch = yield* fs.makeTempDirectoryScoped({
      prefix: "directorate-delta-",
    });

    const scratchFile = Effect.fnUntraced(function* scratchFile(
      name: string,
      version: Version | undefined
    ) {
      if (version === undefined) {
        return "/dev/null";
      }

      const file = paths.join(scratch, name);
      yield* fs.writeFile(file, version.buf);

      return file;
    });

    const original = yield* scratchFile("a", old);
    const file = yield* scratchFile("b", now);

    const body = (yield* git.run(
      repo,
      [
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--no-index",
        "--",
        original,
        file,
      ],
      [0, 1]
    ))
      .replace(/\n$/u, "")
      .split("\n");

    // Use the real names and modes in place of those of the scratch files.
    const start = body.findIndex(
      (l) => l.startsWith("--- ") || l.startsWith("Binary files")
    );

    const a = shown(`a/${path}`);
    const b = shown(`b/${path}`);
    const endOfHeader = body.findIndex((l) => l.startsWith("@@"));

    const headers =
      start === -1
        ? []
        : body
            .slice(start, endOfHeader === -1 ? undefined : endOfHeader)
            .map((l) =>
              rewriteDiffHeader(l, old ? a : "/dev/null", now ? b : "/dev/null")
            );

    return [
      `diff --git ${a} ${b}`,
      ...diffModeLines(old?.mode, now?.mode),
      ...headers,
      ...(endOfHeader === -1 ? [] : body.slice(endOfHeader)),
    ];
  },
  Effect.scoped
);

/** A captured worktree entry as a version, or undefined when absent. */
const liveVersion = (e: LiveEntry) =>
  e.buf === undefined
    ? undefined
    : Version.make({ buf: e.buf, linkTarget: e.linkTarget, mode: e.gitMode });

/** An untracked file as an addition or a net diff when it replaces a staged deletion. */
export const untrackedPiece = Effect.fn("Directorate.untrackedPiece")(
  function* untrackedPiece(
    repo: string,
    path: string,
    base: string,
    deleted?: Piece
  ) {
    const code = deleted ? "M" : "A";

    if (exclusionReason(path)) {
      return { code, lines: [], path } satisfies Piece;
    }

    const now = liveVersion(yield* (yield* Worktree).entry(repo, path));

    if (now === undefined) {
      return deleted;
    }

    const old = deleted ? yield* baseVersion(repo, base, path) : undefined;
    const lines = yield* versionPatch(repo, path, old, now);

    return (
      lines && {
        code,
        lines: [...(deleted && !old ? deleted.lines : []), ...lines],
        path,
      }
    );
  }
);

const changeCode = (old: boolean, now: boolean) => {
  if (!old) {
    return "A";
  }

  return now ? "M" : "D";
};

/**
 * A tracked file git is told not to check (see Git.unwatched), from its base version to its captured one: git's diff shows
 * its index entry instead. `removed` diffs the source of a rename into such a file, which is deleted.
 */
export const unwatchedPiece = Effect.fn("Directorate.unwatchedPiece")(
  function* unwatchedPiece(
    repo: string,
    path: string,
    base: string,
    removed = false
  ) {
    const wt = yield* Worktree;

    if (exclusionReason(path)) {
      const here = !removed && (yield* wt.present(repo, path));
      const mode = yield* baseMode(repo, base, path);

      return {
        code: changeCode(mode !== undefined, here),
        lines: [],
        path,
      } satisfies Piece;
    }

    const old = yield* baseVersion(repo, base, path);
    const now = removed ? undefined : liveVersion(yield* wt.entry(repo, path));
    const lines = yield* versionPatch(repo, path, old, now);

    return (
      lines && {
        code: changeCode(old !== undefined, now !== undefined),
        lines,
        path,
      }
    );
  }
);
