import { Effect, Equal, Option, Schema } from "effect";
import type { FileSystem } from "effect";
import type { PlatformError } from "effect/PlatformError";

import { EpochMillis } from "#platform/stored.ts";
import type { SealId } from "#seal/seal-id.ts";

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

export class StoreVersion extends Schema.Class<
  StoreVersion,
  { readonly brand: unique symbol }
>("directorate/StoreVersion")({
  commit: Schema.NullOr(FileStamp),
  ledger: Schema.NullOr(FileStamp),
  seal: Schema.NullOr(FileStamp),
}) {}

export const sameVersion: (a: StoreVersion, b: StoreVersion) => boolean =
  Equal.equals;

export const versionOf = (
  fs: FileSystem.FileSystem,
  file: (id: SealId, name: string) => string
) => {
  const stampOrNullIfMissing = (
    path: string
  ): Effect.Effect<FileStamp | null, PlatformError> =>
    fs.stat(path).pipe(
      Effect.map((value: Parameters<typeof FileStamp.observed>[0]) =>
        FileStamp.observed(value)
      ),
      Effect.catchReason("PlatformError", "NotFound", () =>
        Effect.succeed(null)
      )
    );

  return Effect.fn("Records.version")(function* version(id: SealId) {
    const [seal, commit, ledger] = yield* Effect.all(
      [
        stampOrNullIfMissing(file(id, "seal.json")),
        stampOrNullIfMissing(file(id, "commit.json")),
        stampOrNullIfMissing(file(id, "ledger.json")),
      ],
      { concurrency: 3 }
    );

    return new StoreVersion({ commit, ledger, seal });
  });
};
