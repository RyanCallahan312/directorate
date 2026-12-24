import { Effect, Schema } from "effect";

import { exclusionReason, isSecret } from "#exclusions.ts";
import {
  GitCommands,
  IO_CONCURRENCY,
  sha256,
  isDeletedSignature,
  isDeletion,
  isRename,
  Worktree,
} from "#platform/platform.ts";
import { encodeUtf8 } from "#platform/utf8.ts";
import { CaptureArtifacts, Records, sealIdOf } from "#records/records.ts";
import type { Seal } from "#seal/record.ts";
import type { CommitPair } from "#seal/resolved-ends.ts";
import { InvalidTarget } from "#seal/resolved-ends.ts";
import type { Target } from "#seal/target.ts";

const isUnmerged = Schema.is(Schema.Literal("U"));
const isSubmodule = Schema.is(Schema.Literal("160000"));

const withheld = (path: string, identity?: string) =>
  identity !== undefined && identity !== ""
    ? `${identity}:withheld:${path}`
    : `withheld:${path}`;

// Why: an excluded destination already withholds its own bytes; retain the origin when that name alone would expose them.
const needsOrigin = (oldPath: string, path: string) =>
  isSecret(oldPath) ||
  (exclusionReason(path) === undefined && Boolean(exclusionReason(oldPath)));

const WITHHELD = /^(?:\d{6}:[0-9a-f]+:)?withheld(?::(?<path>.*))?$/su;

export const isWithheldSignature = Schema.is(
  Schema.String.check(Schema.isPattern(WITHHELD))
);

export const withheldOrigin = (signature: string | undefined) =>
  signature !== undefined && signature !== ""
    ? WITHHELD.exec(signature)?.groups?.["path"]
    : undefined;

export const storesBytes = (path: string, sig: string) =>
  !isDeletedSignature(sig) &&
  !isWithheldSignature(sig) &&
  exclusionReason(path) === undefined;

export const isIndexedBlob = Schema.is(
  Schema.String.check(
    Schema.isPattern(/^\d{6}:[0-9a-f]{40}(?:[0-9a-f]{24})?$/u)
  )
);

const postImageOverlay = (source: Seal) => {
  const sourceFields = source.target.fromIndex ? source.baseSigs : {};

  const entries = new Map(
    Object.entries({
      ...sourceFields,
      ...source.sigs,
    })
  );

  for (const path of source.deleted) {
    entries.set(path, "deleted");
  }

  for (const file of source.files) {
    if (
      file.oldPath !== undefined &&
      file.oldPath !== "" &&
      needsOrigin(file.oldPath, file.path) &&
      !file.isDeleted &&
      !isWithheldSignature(entries.get(file.path))
    ) {
      entries.set(file.path, withheld(file.oldPath));
    }
  }

  return Object.fromEntries(entries);
};

class IndexEntry extends Schema.Class<
  IndexEntry,
  { readonly brand: unique symbol }
>("directorate/IndexEntry")({
  code: Schema.NonEmptyString,
  path: Schema.NonEmptyString,
  oldPath: Schema.optionalKey(Schema.NonEmptyString),
  mode: Schema.String.check(Schema.isPattern(/^\d{6}$/u)),
  oid: Schema.String.check(
    Schema.isPattern(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u)
  ),
}) {
  get signature() {
    if (isDeletion(this.code)) {
      return "deleted";
    }

    const identity = `${this.mode}:${this.oid}`;
    const secret = isSecret(this.path);

    if (
      this.oldPath !== undefined &&
      this.oldPath !== "" &&
      needsOrigin(this.oldPath, this.path)
    ) {
      return withheld(
        this.oldPath,
        secret || isSecret(this.oldPath) ? undefined : identity
      );
    }

    return secret ? "withheld" : identity;
  }
}

const decodeEntry = Schema.decodeUnknownEffect(IndexEntry);

const indexRecord = (records: readonly string[], i: number) => {
  const [, mode, , oid, status] = (records[i] ?? "").split(" ");
  const code = status?.[0];
  const first = records[i + 1];

  const paths = isRename(code)
    ? { oldPath: first, path: records[i + 2] }
    : { path: first };

  return decodeEntry({ code, mode, oid, ...paths }).pipe(
    Effect.mapError(
      (cause) =>
        new InvalidTarget({
          message: `Cannot read a complete index entry: ${cause.message}`,
        })
    )
  );
};

const indexEntries = Effect.fn("Directorate.indexEntries")(
  function* indexEntries(repo: string, base: string, target: Target) {
    const git = yield* GitCommands;

    const records = (yield* git.run(repo, [
      "diff",
      "--cached",
      "--raw",
      "-z",
      "-M",
      "--no-abbrev",
      "--ita-invisible-in-index",
      base,
      "--",
    ])).split("\0");

    const entries = new Map<string, string>();
    const { files } = target;

    for (let i = 0; i < records.length && Boolean(records[i]);) {
      const entry = yield* indexRecord(records, i);
      const { oldPath, path } = entry;
      i += oldPath !== undefined && oldPath !== "" ? 3 : 2;

      if (oldPath !== undefined && oldPath !== "" && files.includes(oldPath)) {
        entries.set(oldPath, "deleted");
      }

      if (!files.includes(path)) {
        continue;
      }

      if (isUnmerged(entry.code)) {
        return yield* new InvalidTarget({
          message: `Resolve the index conflict in ${path} before reviewing the staging area.`,
        });
      }

      entries.set(path, entry.signature);
    }

    return Object.fromEntries(entries);
  }
);

const indexBytes = Effect.fnUntraced(function* indexBytes(
  repo: string,
  path: string,
  signature: string
) {
  const [mode, oid] = signature.split(":");

  if (!(oid !== undefined && oid !== "") || !storesBytes(path, signature)) {
    return yield* Effect.undefined;
  }

  if (isSubmodule(mode)) {
    return encodeUtf8(`Subproject commit ${oid}\n`);
  }

  const buf = yield* (yield* GitCommands).indexedBlob(repo, oid, path);

  if (buf === undefined) {
    return yield* new InvalidTarget({
      message: `The staged blob for ${path} is unavailable. Seal again.`,
    });
  }

  return buf;
});

export const captureIndex = Effect.fn("Directorate.captureIndex")(
  function* captureIndex(seal: Seal) {
    const store = yield* CaptureArtifacts;
    const entries = yield* indexEntries(seal.repo, seal.baseSha, seal.target);
    const write = seal.pinsIndex ? store.writeSnapshot : store.writeBase;
    yield* Effect.forEach(
      Object.entries(entries),
      Effect.fnUntraced(function* snapshot([path, sig]) {
        const buf = yield* indexBytes(seal.repo, path, sig);

        if (buf !== undefined) {
          yield* write(seal, path, buf);
        }
      }),
      { concurrency: IO_CONCURRENCY, discard: true }
    );

    return entries;
  }
);

const observeIndex = (repo: string, base: string, target: Target) =>
  target.usesIndex ? indexEntries(repo, base, target) : Effect.undefined;

export const observedSignatures = Effect.fnUntraced(
  function* observedSignatures(repo: string, base: string, target: Target) {
    const index = yield* observeIndex(repo, base, target);

    if (index && !target.fromIndex) {
      return { sigs: index, baseSigs: undefined };
    }

    const sigs = yield* (yield* Worktree).sigs(
      repo,
      target.fromIndex ? undefined : base,
      target.files
    );

    return { baseSigs: index, sigs };
  }
);

const baselineKey = Effect.fnUntraced(function* baselineKey(
  seal: Seal,
  base: string,
  baseSigs?: Readonly<Record<string, string>>
) {
  if (baseSigs) {
    return yield* (yield* Worktree).fingerprintOf(base, baseSigs);
  }

  if (seal.pinsIndex && seal.target.restricted) {
    return yield* selectedTree(seal.repo, base, seal.target).pipe(
      Effect.flatMap(sha256)
    );
  }

  return base;
});

export const imageFingerprint = Effect.fnUntraced(function* imageFingerprint(
  seal: Seal,
  sigs: Readonly<Record<string, string>>,
  baseSigs?: Readonly<Record<string, string>>
) {
  const wt = yield* Worktree;

  return yield* wt.fingerprintOf(
    yield* baselineKey(seal, seal.baseSha, baseSigs),
    sigs
  );
});

const selectedTree = (repo: string, rev: string, target: Target) => {
  const { files } = target;

  return GitCommands.use((git) => {
    const targetItems = target.scope ?? [];

    return git.run(repo, ["ls-tree", "-r", "-z", rev, "--", ...targetItems]);
  }).pipe(
    Effect.map((out) =>
      out
        .split("\0")
        .filter(
          (line) =>
            line !== "" && files.includes(line.slice(line.indexOf("\t") + 1))
        )
        .join("\0")
    )
  );
};

export const selectedCommitFingerprint = Effect.fnUntraced(
  function* selectedCommitFingerprint(
    repo: string,
    pair: CommitPair,
    target: Target
  ) {
    if (!target.restricted) {
      return yield* pair.fingerprint();
    }

    if (pair.baseSha === pair.headSha) {
      const tree = yield* selectedTree(repo, pair.headSha, target);

      return yield* sha256(`commit:${tree}\0\0${tree}`);
    }

    const [base, head] = yield* Effect.all(
      [
        selectedTree(repo, pair.baseSha, target),
        selectedTree(repo, pair.headSha, target),
      ],
      { concurrency: 2 }
    );

    return yield* sha256(`commit:${base}\0\0${head}`);
  }
);

export const observedFingerprint = Effect.fnUntraced(
  function* observedFingerprint(
    seal: Seal,
    base: string,
    baseline?: Readonly<Record<string, string>>
  ) {
    const { target, repo } = seal;
    const wt = yield* Worktree;
    const index = yield* observeIndex(repo, base, target);

    if (seal.pinsIndex && index) {
      return yield* wt.fingerprintOf(yield* baselineKey(seal, base), index);
    }

    const key = yield* baselineKey(
      seal,
      base,
      target.fromSeal ? baseline : index
    );

    return yield* wt.fingerprint(
      repo,
      target.fromIndex ? undefined : base,
      target.files,
      key
    );
  }
);

export const copyBaseline = Effect.fn("Directorate.copyBaseline")(
  function* copyBaseline(seal: Seal, reuse?: Seal) {
    const id = yield* sealIdOf(seal.target.since ?? "", "lookup");
    const source = reuse ?? (yield* (yield* Records).load(id));

    if (source.repo !== seal.repo || !source.reportedAt) {
      return yield* new InvalidTarget({
        message:
          "The earlier seal is not a reported review in this working tree.",
      });
    }

    const store = yield* CaptureArtifacts;

    const overlay = reuse ? (reuse.baseSigs ?? {}) : postImageOverlay(source);

    const { files } = seal.target;
    const entries = Object.entries(overlay).filter(([p]) => files.includes(p));

    yield* Effect.forEach(
      entries,
      Effect.fnUntraced(function* copy([path, sig]) {
        if (!storesBytes(path, sig)) {
          return yield* Effect.undefined;
        }

        const bytes =
          !reuse && Object.hasOwn(source.sigs ?? {}, path)
            ? yield* store.readSnapshot(source, path)
            : yield* store.readBase(source, path);

        if (bytes === undefined) {
          return yield* new InvalidTarget({
            message: `Cannot recover ${path} from ${id}. Start a fresh review.`,
          });
        }

        yield* store.writeBase(seal, path, bytes);

        return yield* Effect.undefined;
      }),
      { concurrency: IO_CONCURRENCY, discard: true }
    );

    return Object.fromEntries(entries);
  }
);
