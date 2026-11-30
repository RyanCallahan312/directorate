import { Effect, Equal, Option, Schema } from "effect";
import type { FileSystem } from "effect";

import type { SealId } from "../seal/seal-id.ts";

/** One record file as stat sees it, without reading it: inode, modification time, and size (null where unreported). */
class FileStamp extends Schema.Class<
  FileStamp,
  { readonly brand: unique symbol }
>("directorate/FileStamp")({
  ino: Schema.NullOr(Schema.String),
  mtime: Schema.NullOr(Schema.Finite),
  size: Schema.Finite,
}) {}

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
  /** One record file's stamp, or null when it is missing. */
  const stamp = (path: string) =>
    fs.stat(path).pipe(
      Effect.map(
        (info) =>
          new FileStamp({
            ino: info.ino.pipe(
              Option.map(String),
              Option.getOrElse(() => null)
            ),
            mtime: info.mtime.pipe(
              Option.map((at) => at.getTime()),
              Option.getOrElse(() => null)
            ),
            size: Number(info.size),
          })
      ),
      Effect.catchReason("PlatformError", "NotFound", () =>
        Effect.succeed(null)
      )
    );

  /**
   * The review's store version: three stats, no read. A stat that fails other than for a missing file fails the
   * version, so a caller never mistakes an unreadable review for an unchanged one.
   */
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
