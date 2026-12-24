import {
  Effect,
  FileSystem,
  Match,
  Option,
  Path,
  Result,
  Schema,
} from "effect";
import type { PlatformError } from "effect/PlatformError";

import { DEPENDENCY_DIRS, isSecret } from "#exclusions.ts";
import {
  GitCommands,
  UnreadableFile,
  recordedLinkTarget,
} from "#platform/platform.ts";
import { decodeUtf8 } from "#platform/utf8.ts";
import { CaptureArtifacts } from "#records/records.ts";
import { isWithheldSignature } from "#seal/images.ts";
import { AnchorRejected, matchQuote } from "#seal/quote.ts";
import type { Seal } from "#seal/record.ts";
import { isBaseSide, isSealedSide, SIDE_NAMES } from "#seal/region.ts";
import type { Anchor, Side } from "#seal/region.ts";

export const outsideWorktreeScope = (seal: Seal, path: string) =>
  !seal.pinsCommit && !seal.target.includes(path);

export const fromSecrets = (seal: Seal) =>
  new Set(
    seal.files.flatMap((f) =>
      f.oldPath !== undefined && isSecret(f.oldPath) ? [f.path] : []
    )
  );

export const isWithheld = (
  seal: Seal,
  p: string,
  side: Side = "new",
  copied: ReadonlySet<string> = fromSecrets(seal)
) =>
  isSecret(p) ||
  (isSealedSide(side) &&
    (copied.has(p) || isWithheldSignature(seal.sigs?.[p]))) ||
  isWithheldSignature(seal.baseSigs?.[p]);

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

const capturedBase = (git: GitCommands["Service"], seal: Seal, path: string) =>
  seal.baseSigs && Object.hasOwn(seal.baseSigs, path)
    ? CaptureArtifacts.use((store) => store.readBase(seal, path))
    : git.blob(seal.repo, seal.baseSha, path);

const capturedWorktree = Effect.fnUntraced(function* capturedWorktree(
  git: GitCommands["Service"],
  seal: Seal,
  path: string
) {
  const snapshot = yield* (yield* CaptureArtifacts).readSnapshot(seal, path);

  if (snapshot !== undefined) {
    return snapshot;
  }

  if (seal.sigs && Object.hasOwn(seal.sigs, path)) {
    return yield* Effect.undefined;
  }

  return yield* seal.target.fromIndex
    ? capturedBase(git, seal, path)
    : git.blob(seal.repo, seal.baseSha, path);
});

const sealedBytes = Effect.fnUntraced(function* sealedBytes(
  seal: Seal,
  p: string,
  side: Side = "new"
) {
  const git = yield* GitCommands;

  return yield* Match.value(capturedSource(seal, p, side)).pipe(
    Match.when("base", () => capturedBase(git, seal, p)),
    Match.when("head", () => git.blob(seal.repo, seal.headSha, p)),
    Match.when("snapshot", () => capturedWorktree(git, seal, p)),
    Match.when("unavailable", () => Effect.undefined),
    Match.exhaustive
  );
});

export const linesOf = (content: string) =>
  content.replace(/\n$/u, "").split("\n");

export const sealedFile = (seal: Seal, path: string, side: Side = "new") =>
  sealedBytes(seal, path, side).pipe(
    Effect.map((bytes) => bytes && decodeUtf8(bytes))
  );

export const inDependencyDir = (p: string) => DEPENDENCY_DIRS.test(`${p}/`);

export class NotInSeal extends Schema.TaggedError<
  NotInSeal,
  { readonly brand: unique symbol }
>()("NotInSeal", { message: Schema.String }) {}

export class Withheld extends Schema.TaggedError<
  Withheld,
  { readonly brand: unique symbol }
>()("Withheld", { message: Schema.String }) {}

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

export const looksBinary = (buf: Uint8Array) =>
  buf.subarray(0, 8000).includes(0);

const LIVE_READ_MAX_BYTES = 4 * 1024 * 1024;

export const insideRoot = (paths: Path.Path, root: string, abs: string) => {
  const rel = paths.relative(root, abs).split(paths.sep).join("/");

  return rel === ".." || rel.startsWith("../") || paths.isAbsolute(rel)
    ? Option.none()
    : Option.some(rel);
};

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

  if (!(yield* (yield* GitCommands).isIgnored(seal.repo, rel))) {
    return yield* new NotInSeal({ message: `${p} not found at the seal` });
  }

  return { abs, missing, rel, root };
});

const mayReadLiveDependency = (seal: Seal, path: string, side: Side) =>
  !isBaseSide(side) &&
  !seal.deleted.includes(path) &&
  !seal.files.some((file) => file.path === path);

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

  if (!mayReadLiveDependency(seal, p, side)) {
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

    const signatures = isBaseSide(anchor.side) ? seal.baseSigs : seal.sigs;

    const target =
      signatures && Object.hasOwn(signatures, anchor.path)
        ? recordedLinkTarget(signatures[anchor.path], content)
        : undefined;

    const displayed = matchQuote(anchor, quote, linesOf(content));

    return yield* Effect.fromResult(
      target === undefined || Result.isSuccess(displayed)
        ? displayed
        : matchQuote(anchor, quote, linesOf(target))
    );
  }
);
