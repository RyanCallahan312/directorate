import { Option, Bytes, Effect, FileSystem, Path, Schema } from "effect";

import { exclusionReason } from "#exclusions.ts";
import {
  GitCommands,
  isDeletedSignature,
  recordedFile,
  Worktree,
} from "#platform/platform.ts";
import type { LiveEntry } from "#platform/platform.ts";
import { CaptureArtifacts } from "#records/records.ts";
import { shown } from "#seal/diff.ts";
import { isWithheldSignature, isIndexedBlob } from "#seal/images.ts";
import type { Piece } from "#seal/raw-diff.ts";
import type { Seal } from "#seal/record.ts";
import { InvalidTarget } from "#seal/resolved-ends.ts";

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

class Version extends Schema.Class<Version, { readonly brand: unique symbol }>(
  "directorate/Version"
)({
  buf: Schema.Uint8Array,
  linkTarget: Schema.optional(Schema.Uint8Array),
  mode: Schema.String,
}) {
  matches(now: Version) {
    return (
      this.mode === now.mode &&
      Bytes.Equivalence(this.buf, now.linkTarget ?? now.buf)
    );
  }
}

const sameVersion = (old: Version | undefined, now: Version | undefined) =>
  old === undefined || now === undefined ? old === now : old.matches(now);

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

  return Option.getOrUndefined(
    Option.filter(
      Option.fromNullishOr(out.split(" ", 1)[0]),
      (value) => value !== ""
    )
  );
});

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

const renderVersionPatch = (
  path: string,
  body: readonly string[],
  old: Version | undefined,
  now: Version | undefined
) => {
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

  const patchBody = endOfHeader === -1 ? [] : body.slice(endOfHeader);

  return [
    `diff --git ${a} ${b}`,
    ...diffModeLines(old?.mode, now?.mode),
    ...headers,
    ...patchBody,
  ];
};

const versionPatch = Effect.fn("Directorate.versionPatch")(
  function* versionPatch(
    repo: string,
    path: string,
    old: Version | undefined,
    now: Version | undefined
  ) {
    if (sameVersion(old, now)) {
      return yield* Effect.undefined;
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

    return renderVersionPatch(path, body, old, now);
  },
  Effect.scoped
);

const liveVersion = (e: LiveEntry) =>
  e.buf === undefined
    ? undefined
    : Version.make({ buf: e.buf, linkTarget: e.linkTarget, mode: e.gitMode });

export const untrackedPiece = Effect.fn("Directorate.untrackedPiece")(
  function* untrackedPiece(
    repo: string,
    path: string,
    base: string,
    deleted?: Piece
  ) {
    const code = deleted ? "M" : "A";

    if (exclusionReason(path) !== undefined) {
      return { code, lines: [], path } satisfies Piece;
    }

    const now = liveVersion(yield* (yield* Worktree).entry(repo, path));

    if (now === undefined) {
      return deleted;
    }

    const old = deleted ? yield* baseVersion(repo, base, path) : undefined;
    const lines = yield* versionPatch(repo, path, old, now);

    const deletedItems = deleted && !old ? deleted.lines : [];

    return (
      lines && {
        code,
        lines: [...deletedItems, ...lines],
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

export const unwatchedPiece = Effect.fn("Directorate.unwatchedPiece")(
  function* unwatchedPiece(
    repo: string,
    path: string,
    base: string,
    removed?: boolean
  ) {
    const wt = yield* Worktree;

    if (exclusionReason(path) !== undefined) {
      const here = removed !== true && (yield* wt.present(repo, path));
      const mode = yield* baseMode(repo, base, path);

      return {
        code: changeCode(mode !== undefined, here),
        lines: [],
        path,
      } satisfies Piece;
    }

    const old = yield* baseVersion(repo, base, path);

    const now =
      removed === true ? undefined : liveVersion(yield* wt.entry(repo, path));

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

const recordedVersion = Effect.fnUntraced(function* recordedVersion(
  path: string,
  signature: string,
  bytes: Effect.Effect<Uint8Array | undefined>
) {
  if (isDeletedSignature(signature)) {
    return yield* Effect.undefined;
  }

  const buf = yield* bytes;

  if (!buf) {
    return yield* new InvalidTarget({
      message: `Cannot read the captured version of ${path}.`,
    });
  }

  return Version.make(recordedFile(signature, buf));
});

const excludedPiece = Effect.fnUntraced(function* excludedPiece(
  seal: Seal,
  path: string,
  signature: string,
  next: string | undefined
) {
  const old = !isDeletedSignature(signature);

  const now =
    next === undefined
      ? (yield* baseMode(seal.repo, seal.baseSha, path)) !== undefined
      : !isDeletedSignature(next);

  if (!old && !now) {
    return yield* Effect.undefined;
  }

  if (
    next !== undefined &&
    next !== "" &&
    now &&
    isIndexedBlob(signature) &&
    !isWithheldSignature(next)
  ) {
    const entry = yield* (yield* Worktree).entry(seal.repo, path);

    if (yield* entry.matchesBlob(signature)) {
      return yield* Effect.undefined;
    }
  }

  return { code: changeCode(old, now), lines: [], path } satisfies Piece;
});

export const baselinePiece = Effect.fnUntraced(function* baselinePiece(
  seal: Seal,
  path: string,
  signature: string,
  next: string | undefined
) {
  if (signature === next && !isWithheldSignature(signature)) {
    return yield* Effect.undefined;
  }

  if (exclusionReason(path) !== undefined || isWithheldSignature(signature)) {
    return yield* excludedPiece(seal, path, signature, next);
  }

  const store = yield* CaptureArtifacts;

  const old = yield* recordedVersion(
    path,
    signature,
    store.readBase(seal, path)
  );

  const now =
    next === undefined
      ? yield* baseVersion(seal.repo, seal.baseSha, path)
      : yield* recordedVersion(path, next, store.readSnapshot(seal, path));

  const lines = yield* versionPatch(seal.repo, path, old, now);

  return lines && { code: changeCode(Boolean(old), Boolean(now)), lines, path };
});
