import { Effect, FileSystem, Path, Schema } from "effect";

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
});
