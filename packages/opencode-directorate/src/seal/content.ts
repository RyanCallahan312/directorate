// Directorate sealed content: a file as the seal pinned it, and the checks that tie quotes and evidence to that content.
import { Effect, FileSystem, Match, Option, Path, Schema } from "effect";
import type { PlatformError } from "effect/PlatformError";

import { DEPENDENCY_DIRS, inScope, isSecret, scopeOf } from "../exclusions.ts";
import { Git, UnreadableFile } from "../platform/platform.ts";
import { decodeUtf8 } from "../platform/utf8.ts";
import { Records } from "../records/records.ts";
import { AnchorRejected, matchQuote } from "./quote.ts";
import type { Seal } from "./record.ts";
import { isBaseSide, isSealedSide, SIDE_NAMES } from "./region.ts";
import type { Anchor, Side } from "./region.ts";

export const outsideWorktreeScope = (seal: Seal, path: string) =>
  !seal.pinsCommit && !inScope(path, scopeOf(seal.target.paths));

/** The sealed files renamed or copied from a secret-like path: their content came from there. */
export const fromSecrets = (seal: Seal) =>
  new Set(
    seal.files.flatMap((f) =>
      f.oldPath !== undefined && isSecret(f.oldPath) ? [f.path] : []
    )
  );

/**
 * Content withheld from every tool: a secret-like path, or on the sealed side a file renamed or copied from one. Pass
 * `fromSecrets(seal)` as `copied` when checking many paths.
 */
export const isWithheld = (
  seal: Seal,
  p: string,
  side: Side = "new",
  copied: ReadonlySet<string> = fromSecrets(seal)
) => isSecret(p) || (isSealedSide(side) && copied.has(p));

/** A path's bytes on one side of the seal. Paths arrive in repository form, checked by RepoPath at the tool boundary. */
export const legacySealedBytes = Effect.fnUntraced(function* legacySealedBytes(
  seal: Seal,
  p: string,
  side: Side = "new"
) {
  const git = yield* Git;

  if (isBaseSide(side)) {
    return yield* git.blob(seal.repo, seal.baseSha, p);
  }

  if (isWithheld(seal, p)) {
    return;
  }

  if (seal.pinsCommit) {
    return yield* git.blob(seal.repo, seal.headSha, p);
  }

  if (seal.deleted.includes(p)) {
    return;
  }

  const snap = yield* (yield* Records).readSnapshot(seal, p);

  if (snap !== undefined) {
    return snap;
  }

  // Changed but withheld (excluded) files have no sealed content; everything else unchanged is the base.
  if (seal.sigs && p in seal.sigs) {
    return;
  }

  return yield* git.blob(seal.repo, seal.baseSha, p);
});

const CapturedSourceSchema = Schema.Literals([
  "base",
  "head",
  "snapshot",
  "unavailable",
]);

const capturedSource = (seal: Seal, path: string, side: Side) => {
  if (isBaseSide(side)) {
    return CapturedSourceSchema.make("base");
  }

  if (isWithheld(seal, path)) {
    return CapturedSourceSchema.make("unavailable");
  }

  if (seal.pinsCommit) {
    return CapturedSourceSchema.make("head");
  }

  return CapturedSourceSchema.make(
    seal.deleted.includes(path) ? "unavailable" : "snapshot"
  );
};

const capturedWorktree = Effect.fnUntraced(function* capturedWorktree(
  git: Git["Service"],
  seal: Seal,
  path: string
) {
  const snapshot = yield* (yield* Records).readSnapshot(seal, path);

  if (snapshot !== undefined) {
    return snapshot;
  }

  if (seal.sigs && path in seal.sigs) {
    return;
  }

  return yield* git.blob(seal.repo, seal.baseSha, path);
});

const sealedBytes = Effect.fnUntraced(function* sealedBytes(
  seal: Seal,
  p: string,
  side: Side = "new"
) {
  const git = yield* Git;

  return yield* Match.value(capturedSource(seal, p, side)).pipe(
    Match.when("base", () => git.blob(seal.repo, seal.baseSha, p)),
    Match.when("head", () => git.blob(seal.repo, seal.headSha, p)),
    Match.when("snapshot", () => capturedWorktree(git, seal, p)),
    Match.when("unavailable", () => Effect.undefined),
    Match.exhaustive
  );
});

/** A file's lines: a final newline ends the last line rather than starting another. */
export const linesOf = (content: string) =>
  content.replace(/\n$/u, "").split("\n");

export const sealedFile = (seal: Seal, path: string, side: Side = "new") =>
  sealedBytes(seal, path, side).pipe(
    Effect.map((bytes) => bytes && decodeUtf8(bytes))
  );

/** Whether a repository path lies in a dependency directory (node_modules, vendor, venv, …); a directory counts too. */
export const inDependencyDir = (p: string) => DEPENDENCY_DIRS.test(`${p}/`);

/** A path, region, or line the seal does not hold. */
export class NotInSeal extends Schema.TaggedError<
  NotInSeal,
  { readonly brand: unique symbol }
>()("NotInSeal", { message: Schema.String }) {}

/** A secret-like path, or one renamed or copied from one: never shown. An installed file too large or binary to read. */
export class Withheld extends Schema.TaggedError<
  Withheld,
  { readonly brand: unique symbol }
>()("Withheld", { message: Schema.String }) {}

/** A path missing on disk is not in the seal; any other filesystem error (permissions, I/O) leaves `path` unreadable. */
const orNotInSeal =
  (message: string, path: string) =>
  <A, R>(self: Effect.Effect<A, PlatformError, R>) =>
    self.pipe(
      Effect.catchReason("PlatformError", "NotFound", () =>
        Effect.fail(new NotInSeal({ message }))
      ),
      Effect.catchTag("PlatformError", (e) =>
        Effect.fail(new UnreadableFile({ path, reason: e.message }))
      )
    );

/** Whether bytes look binary, as git judges it: a NUL byte in the first 8,000. */
export const looksBinary = (buf: Uint8Array) =>
  buf.subarray(0, 8000).includes(0);

/** The largest installed dependency file read from disk: 4 MiB. */
const LIVE_READ_MAX_BYTES = 4 * 1024 * 1024;

/** The repository form of `abs`, relative to `root`, or none when it lies outside `root`. */
export const insideRoot = (paths: Path.Path, root: string, abs: string) => {
  const rel = paths.relative(root, abs).split(paths.sep).join("/");

  return rel === ".." || rel.startsWith("../") || paths.isAbsolute(rel)
    ? Option.none()
    : Option.some(rel);
};

/**
 * An installed dependency file or directory on disk, which is outside the seal: allowed only when its resolved path is in
 * the repository, in a gitignored dependency directory, and not secret-like. It is resolved before git sees it: package
 * managers such as Bun and pnpm link packages into a store, and git refuses a path beyond a symbolic link.
 */
export const installed = Effect.fn("Directorate.installed")(function* installed(
  seal: Seal,
  p: string
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const missing = `${p} not found (installed dependencies: directorate_ls lists a dependency directory)`;

  if (isSecret(p) || !inDependencyDir(p)) {
    return yield* new NotInSeal({ message: `${p} not found at the seal` });
  }

  const [root, abs] = yield* Effect.all(
    [fs.realPath(seal.repo), fs.realPath(paths.join(seal.repo, p))],
    { concurrency: 2 }
  ).pipe(orNotInSeal(missing, p));

  const inside = insideRoot(paths, root, abs);

  if (Option.isNone(inside)) {
    return yield* new NotInSeal({
      message: `${p} resolves outside the repository`,
    });
  }

  const rel = inside.value;

  if (isSecret(rel) || !inDependencyDir(rel)) {
    return yield* new Withheld({ message: `${p} resolves to a withheld path` });
  }

  if (!(yield* (yield* Git).isIgnored(seal.repo, rel))) {
    return yield* new NotInSeal({ message: `${p} not found at the seal` });
  }

  return { abs, missing, rel, root };
});

/** Sealed content, else an installed dependency on disk (see installed). Secrets are withheld. */
export const readable = Effect.fn("Directorate.readable")(function* readable(
  seal: Seal,
  p: string,
  side: Side = "new"
) {
  const fs = yield* FileSystem.FileSystem;

  if (isWithheld(seal, p, side)) {
    return yield* new Withheld({
      message: isSecret(p)
        ? `${p} is a secret-like path; content withheld`
        : `${p} was renamed or copied from a secret-like path; content withheld`,
    });
  }

  const sealed = yield* sealedFile(seal, p, side);

  if (sealed !== undefined) {
    return { content: sealed, live: false };
  }

  if (
    isBaseSide(side) ||
    seal.deleted.includes(p) ||
    seal.files.some((f) => f.path === p)
  ) {
    return yield* new NotInSeal({
      message: `${p} does not exist on the ${SIDE_NAMES[side]} side`,
    });
  }

  const dep = yield* installed(seal, p);
  const onDisk = orNotInSeal(dep.missing, p);
  const { size } = yield* fs.stat(dep.abs).pipe(onDisk);

  if (Number(size) > LIVE_READ_MAX_BYTES) {
    return yield* new Withheld({
      message: `${p} is ${Number(size)} bytes; installed files over 4 MiB are not read`,
    });
  }

  const bytes = yield* fs.readFile(dep.abs).pipe(onDisk);

  if (looksBinary(bytes)) {
    return yield* new Withheld({ message: `${p} is a binary file` });
  }

  return { content: decodeUtf8(bytes), live: true };
});

const rejected = (e: NotInSeal | Withheld) =>
  Effect.fail(
    new AnchorRejected({
      message: `${e.message}. Use side:"old" for removed code.`,
    })
  );

export const checkQuote = Effect.fn("Directorate.checkQuote")(
  function* checkQuote(
    seal: Seal,
    anchor: Pick<Anchor, "endLine" | "line" | "path" | "side">,
    quote: string
  ) {
    if (isSealedSide(anchor.side) && outsideWorktreeScope(seal, anchor.path)) {
      return yield* new AnchorRejected({
        message: `${anchor.path} is outside the sealed scope; only the base is available. Use side:"old" to anchor to the base.`,
      });
    }

    const { content } = yield* readable(seal, anchor.path, anchor.side).pipe(
      Effect.catchTags({ NotInSeal: rejected, Withheld: rejected })
    );

    return yield* Effect.fromResult(
      matchQuote(anchor, quote, linesOf(content))
    );
  }
);
