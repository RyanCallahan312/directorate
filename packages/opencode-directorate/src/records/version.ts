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
}) {}

export class StoreVersion extends Schema.Class<
  StoreVersion,
  { readonly brand: unique symbol }
>("directorate/StoreVersion")({
  commit: Schema.NullOr(FileStamp),
  ledger: Schema.NullOr(FileStamp),
  seal: Schema.NullOr(FileStamp),
}) {}

export const sameVersion = (a: StoreVersion, b: StoreVersion) =>
  Equal.equals(a, b);

export const versionOf = (
  fs: FileSystem.FileSystem,
  file: (id: SealId, name: string) => string
) => {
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
              Option.map((modified) => EpochMillis.make(modified.getTime())),
              Option.getOrElse(() => null)
            ),
            size: Number(info.size),
          })
      ),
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
