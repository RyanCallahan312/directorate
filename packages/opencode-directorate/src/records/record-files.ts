import { Effect, FileSystem, Path, Schema } from "effect";

import { RecordDamaged } from "#records/record-errors.ts";
import { StateRoot } from "#records/state-root.ts";

const ReplaceSchema = Schema.Struct({
  mode: Schema.optionalKey(Schema.Finite),
  prefix: Schema.String,
});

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
}).pipe(Effect.withSpan("Directorate.replacer"));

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
}).pipe(Effect.withSpan("Directorate.openRecordFiles"));

export type RecordFiles = Effect.Success<typeof openRecordFiles>;
