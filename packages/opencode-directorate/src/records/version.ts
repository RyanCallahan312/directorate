import { Effect, Equal, Option, Schema } from "effect";
import type { FileSystem } from "effect";

import { EpochMillis } from "../platform/stored.ts";
import type { SealId } from "../seal/seal-id.ts";

class FileStamp extends Schema.Class<
  FileStamp,
  { readonly brand: unique symbol }
>("directorate/FileStamp")({
  ino: Schema.NullOr(Schema.String),
  mtime: Schema.NullOr(EpochMillis),
  size: Schema.Finite,
}) {
  static observed(info: FileSystem.File.Info) {
    return new FileStamp({
      ino: Option.match(info.ino, { onNone: () => null, onSome: String }),
      mtime: Option.match(info.mtime, {
        onNone: () => null,
        onSome: (modified) => EpochMillis.make(modified.getTime()),
      }),
      size: Number(info.size),
    });
  }
}

/**
 * A review's store version: the stamps of seal.json, commit.json and ledger.json (null for a missing file). Every
 * committed write replaces one of them through a renamed temporary file, so any change to the review's committed
 * content changes the version; comparing two versions is how a live writer notices an edit made outside it.
 */
export class StoreVersion extends Schema.Class<
  StoreVersion,
  { readonly brand: unique symbol }
>("directorate/StoreVersion")({
  commit: Schema.NullOr(FileStamp),
  ledger: Schema.NullOr(FileStamp),
  seal: Schema.NullOr(FileStamp),
}) {}

/** Whether two store versions name the same committed state of a review. */
export const sameVersion = (a: StoreVersion, b: StoreVersion) =>
  Equal.equals(a, b);

export const versionOf = (
  fs: FileSystem.FileSystem,
  file: (id: SealId, name: string) => string
) => {
  const stamp = (path: string) =>
    fs.stat(path).pipe(
      Effect.map(FileStamp.observed),
      Effect.catchReason("PlatformError", "NotFound", () =>
        Effect.succeed(null)
      )
    );

  return Effect.fn("Records.version")(function* version(id: SealId) {
    const [seal, commit, ledger] = yield* Effect.all(
      [
        stamp(file(id, "seal.json")),
        stamp(file(id, "commit.json")),
        stamp(file(id, "ledger.json")),
      ],
      { concurrency: 3 }
    );

    return new StoreVersion({ commit, ledger, seal });
  });
};
