import {
  Bytes,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
} from "effect";
import { Digest } from "effect/crypto";
import type { PlatformError } from "effect/PlatformError";

import type { FileSelection } from "#exclusions.ts";
import { isSecret } from "#exclusions.ts";
import { GitCommands, UnreadableFile } from "#platform/git/command.ts";
import { GitListing } from "#platform/git/listing.ts";
import { sha256 } from "#platform/hash.ts";
import { encodeUtf8 } from "#platform/utf8.ts";

export const IO_CONCURRENCY = 16;

const FileTypeSchema = Schema.Literals([
  "File",
  "Directory",
  "SymbolicLink",
  "BlockDevice",
  "CharacterDevice",
  "FIFO",
  "Socket",
  "Unknown",
]);

export const isFile = Schema.is(FileTypeSchema.pick(["File"]));

export const isDirectory = Schema.is(FileTypeSchema.pick(["Directory"]));

const isSymbolicLink = Schema.is(FileTypeSchema.pick(["SymbolicLink"]));

const isFileOrLink = Schema.is(FileTypeSchema.pick(["File", "SymbolicLink"]));

const EntryModeSchema = Schema.Literals([
  "absent",
  "link",
  "exec",
  "file",
  "gitlink",
]);

const isGitlink = Schema.is(EntryModeSchema.pick(["gitlink"]));

const isLinkMode = Schema.is(EntryModeSchema.pick(["link"]));

const GIT_MODES = Schema.Record(EntryModeSchema, Schema.String).make({
  absent: "100644",
  exec: "100755",
  file: "100644",
  gitlink: "160000",
  link: "120000",
});

const isEntryMode = Schema.is(EntryModeSchema);

const LINK_LABEL = "symlink -> ";
const LINK_PREFIX = encodeUtf8(LINK_LABEL);
const LINK_END = encodeUtf8("\n");

export const recordedLinkTarget = (
  signature: string | undefined,
  content: string
) =>
  isLinkMode(signature?.split(":", 1)[0]) &&
  content.startsWith(LINK_LABEL) &&
  content.endsWith("\n")
    ? content.slice(LINK_LABEL.length, -1)
    : undefined;

export class LiveEntry extends Schema.Class<
  LiveEntry,
  { readonly brand: unique symbol }
>("directorate/LiveEntry")({
  buf: Schema.optionalKey(Schema.Uint8Array),
  mode: EntryModeSchema,
}) {
  get gitMode() {
    return GIT_MODES[this.mode];
  }

  get isSubmodule() {
    return isGitlink(this.mode);
  }

  get isLink() {
    return isLinkMode(this.mode);
  }

  /** Compare an excluded file to a staged identity without retrieving or retaining its blob. */
  matchesBlob(signature: string) {
    const [mode, oid] = signature.split(":");
    const bytes = this.linkTarget ?? this.buf;

    if (!bytes || !(oid !== undefined && oid !== "") || mode !== this.gitMode) {
      return Effect.succeed(false);
    }

    const header = encodeUtf8(`blob ${bytes.byteLength}\0`);
    const algorithm = oid.length === 64 ? Digest.sha256 : Digest.sha1;

    return Digest.Digest.use((digest) =>
      digest.digestHex(algorithm, Bytes.concat([header, bytes]))
    ).pipe(Effect.map((hash) => hash === oid));
  }

  get linkTarget() {
    return this.isLink && this.buf !== undefined
      ? this.buf.subarray(LINK_PREFIX.byteLength, -LINK_END.byteLength)
      : undefined;
  }
}

/** Index blobs contain a raw target; only a worktree link carries the display wrapper. */
export const recordedFile = (signature: string, buf: Uint8Array) => {
  const [mode] = signature.split(":");

  if (isEntryMode(mode)) {
    const entry = LiveEntry.make({ mode, buf });

    return { mode: entry.gitMode, buf: entry.linkTarget ?? buf };
  }

  return {
    mode:
      mode !== undefined && mode !== "" && /^\d{6}$/u.test(mode)
        ? mode
        : GIT_MODES.file,
    buf,
  };
};

const linkEntry = (target: Uint8Array) =>
  LiveEntry.make({
    buf: Bytes.concat([LINK_PREFIX, target, LINK_END]),
    mode: "link",
  });

const absent = LiveEntry.make({ mode: "absent" });

export const isDeletedSignature = Schema.is(Schema.Literal("deleted"));

const orMissing = <A, R>(self: Effect.Effect<A, PlatformError, R>) =>
  self.pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined)
  );

const unreadable = (path: string) =>
  Effect.mapError(
    (e: Error) => new UnreadableFile({ path, reason: e.message })
  );

const observePath = Effect.fnUntraced(function* observePath(
  repo: string,
  path: string
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const parts = path.split("/");

  for (let i = 1; i < parts.length; i += 1) {
    const parent = yield* orMissing(
      fs.lstat(paths.join(repo, ...parts.slice(0, i)))
    );

    if (!isDirectory(parent?.type)) {
      return Option.none();
    }
  }

  const abs = paths.join(repo, path);
  const info = yield* orMissing(fs.lstat(abs));

  return info === undefined ? Option.none() : Option.some({ abs, info });
});

const present = (repo: string, path: string) =>
  observePath(repo, path).pipe(
    Effect.map(Option.exists(({ info }) => isFileOrLink(info.type))),
    unreadable(path)
  );

const submoduleHead = Effect.fnUntraced(function* submoduleHead(abs: string) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const git = yield* GitCommands;

  if ((yield* orMissing(fs.lstat(paths.join(abs, ".git")))) === undefined) {
    return yield* Effect.undefined;
  }

  const head = (yield* git
    .run(abs, ["rev-parse", "--verify", "-q", "HEAD"], [0, 1])
    .pipe(Effect.orElseSucceed(() => ""))).trim();

  return head || undefined;
});

const readSubmodule = (abs: string) =>
  submoduleHead(abs).pipe(
    Effect.map((head) =>
      head === undefined
        ? absent
        : LiveEntry.make({
            buf: encodeUtf8(`Subproject commit ${head}\n`),
            mode: "gitlink",
          })
    )
  );

const readRegularFile = Effect.fnUntraced(function* readRegularFile(
  repo: string,
  path: string,
  {
    abs,
    info,
  }: Option.Option.Value<Effect.Success<ReturnType<typeof observePath>>>
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const git = yield* GitCommands;
  const buf = yield* orMissing(fs.readFile(abs));

  if (buf === undefined) {
    return absent;
  }

  const indexed =
    paths.sep === "\\" ? yield* git.indexMode(repo, path) : undefined;

  if (indexed === GIT_MODES.link) {
    return linkEntry(buf);
  }

  const executable =
    indexed === undefined
      ? /[1357]/u.test(info.mode.toString(8).slice(-3))
      : indexed === GIT_MODES.exec;

  return LiveEntry.make({ buf, mode: executable ? "exec" : "file" });
});

const entry = Effect.fn("Worktree.entry")(
  function* entry(repo: string, path: string) {
    const fs = yield* FileSystem.FileSystem;
    const observed = yield* observePath(repo, path);

    if (Option.isNone(observed)) {
      return absent;
    }

    const { abs, info } = observed.value;

    if (isDirectory(info.type) && !path.endsWith("/")) {
      return yield* readSubmodule(abs);
    }

    if (isSymbolicLink(info.type)) {
      const link = yield* orMissing(fs.readLink(abs));

      return link === undefined ? absent : linkEntry(encodeUtf8(link));
    }

    return isFile(info.type)
      ? yield* readRegularFile(repo, path, observed.value)
      : absent;
  },
  (effect, _repo, path) => effect.pipe(unreadable(path))
);

const sign = (e: LiveEntry) =>
  e.buf === undefined
    ? Effect.succeed("deleted")
    : sha256(e.buf).pipe(Effect.map((digest) => `${e.mode}:${digest}`));

const signWithheld = (repo: string, path: string) =>
  present(repo, path).pipe(
    Effect.map((here) => (here ? "withheld" : "deleted"))
  );

const signature = Effect.fnUntraced(function* signature(
  repo: string,
  path: string,
  gone: ReadonlySet<string>
) {
  if (gone.has(path)) {
    return { sig: "deleted" };
  }

  if (isSecret(path)) {
    return { sig: yield* signWithheld(repo, path) };
  }

  const read = yield* entry(repo, path);

  return { entry: read, sig: yield* sign(read) };
});

const changes = Effect.fnUntraced(function* changes(
  repo: string,
  base: string | undefined,
  files: FileSelection
) {
  const listing = yield* GitListing;

  const { names, hidden, gone } = yield* listing.changes(
    repo,
    base,
    files.paths,
    files.untracked
  );

  return {
    names: names.filter((p) => files.includes(p)),
    hidden: hidden.filter((p) => files.includes(p)),
    gone,
  };
});

const sigs = Effect.fn("Worktree.sigs")(function* sigs(
  repo: string,
  base: string | undefined,
  files: FileSelection
) {
  const { gone, names } = yield* changes(repo, base, files);

  const signed = yield* Effect.forEach(
    names,
    (f) =>
      signature(repo, f, gone).pipe(Effect.map(({ sig }) => [f, sig] as const)),
    { concurrency: IO_CONCURRENCY }
  );

  return Object.fromEntries(signed);
});

const fingerprintOf = (
  base: string,
  signatures: Readonly<Record<string, string>>
) =>
  sha256(
    `wt:${base}\0${Object.entries(signatures)
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${k}\0${v}`)
      .join("\0")}`
  );

const make = Effect.gen(function* make() {
  const services = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | GitCommands | GitListing | Digest.Digest
  >().pipe(
    Effect.map(
      Context.pick(
        FileSystem.FileSystem,
        Path.Path,
        GitCommands,
        GitListing,
        Digest.Digest
      )
    )
  );

  const provide = Effect.provideContext(services);

  return {
    changes: (...args: Parameters<typeof changes>) =>
      changes(...args).pipe(provide),
    entry: (repo: string, path: string) => entry(repo, path).pipe(provide),
    fingerprint: (
      repo: string,
      base: string | undefined,
      files: FileSelection,
      key: string
    ) =>
      sigs(repo, base, files).pipe(
        Effect.flatMap((s) => fingerprintOf(key, s)),
        provide
      ),
    fingerprintOf: (...args: Parameters<typeof fingerprintOf>) =>
      fingerprintOf(...args).pipe(provide),
    present: (repo: string, path: string) => present(repo, path).pipe(provide),
    signature: (...args: Parameters<typeof signature>) =>
      signature(...args).pipe(provide),
    sigs: (...args: Parameters<typeof sigs>) => sigs(...args).pipe(provide),
  };
});

export class Worktree extends Context.Service<
  Worktree,
  Effect.Success<typeof make>
>()("directorate/Worktree") {
  static readonly make = make;
  static readonly layer = Layer.effect(this, this.make);
}
