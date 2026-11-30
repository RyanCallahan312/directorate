import { Effect, FileSystem, Path, Schema } from "effect";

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
    const directory = yield* fs.makeTempDirectoryScoped({
      directory: paths.dirname(path),
      prefix: options.prefix,
    });

    const tmp = paths.join(directory, "payload");
    yield* fs.writeFileString(tmp, text, { mode: options.mode });
    yield* fs.rename(tmp, path);
  }, Effect.scoped);
});
