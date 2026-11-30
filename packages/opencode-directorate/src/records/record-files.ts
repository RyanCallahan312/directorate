import { Effect, FileSystem, Path, Schema } from "effect";

import { RecordDamaged } from "./record-errors.ts";
import { StateRoot } from "./state-root.ts";

/** How a file is replaced: its temporary sibling's name prefix, and the mode the text is written with. */
const ReplaceSchema = Schema.Struct({
  mode: Schema.optionalKey(Schema.Finite),
  prefix: Schema.String,
});

/**
 * Replacing files whole with the given filesystem: the text goes to a temporary sibling first, renamed over the file
 * once written, so a reader sees the old text or the new, never part of either.
 */
export const replacer = Effect.gen(function* replacer() {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;

  return Effect.fnUntraced(function* replace(
    path: string,
    text: string,
    options: typeof ReplaceSchema.Type
  ) {
    const sibling = yield* fs.makeTempDirectoryScoped({
      directory: paths.dirname(path),
      prefix: options.prefix,
    });

    const tmp = paths.join(sibling, "payload");
    yield* fs.writeFileString(tmp, text, { mode: options.mode });
    yield* fs.rename(tmp, path);
  }, Effect.scoped);
});

export const openRecordFiles = Effect.gen(function* openRecordFiles() {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const root = yield* StateRoot;
  const replace = yield* replacer;

  const file = (id: string, ...names: string[]) =>
    paths.join(root, id, ...names);

  const writeText = Effect.fn("Records.writeText")(function* writeText(
    path: string,
    text: string
  ) {
    yield* replace(path, text, { mode: 0o600, prefix: ".directorate-write-" });
  });

  /** A record file's text, or undefined when it is missing; any other read failure is damage, `unreadable` saying which. */
  const readRecord = (id: string, path: string, unreadable: string) =>
    fs.readFileString(path).pipe(
      Effect.catchReason(
        "PlatformError",
        "NotFound",
        () => Effect.undefined,
        (_, e) =>
          Effect.fail(
            new RecordDamaged({ detail: e.message, id, what: unreadable })
          )
      )
    );

  return { file, readRecord, root, writeText };
});

export type RecordFiles = Effect.Success<typeof openRecordFiles>;
