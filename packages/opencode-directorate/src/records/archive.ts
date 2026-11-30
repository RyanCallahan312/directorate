import {
  ByteSize,
  Duration,
  Effect,
  FileSystem,
  Option,
  Path,
  Schema,
  Stream,
} from "effect";
import { Zip } from "effect/encoding";
import type { PlatformError } from "effect/PlatformError";

import { isDirectory, isFile } from "../platform/platform.ts";
import type { SealId } from "../seal/seal-id.ts";

export class ExportFailed extends Schema.TaggedError<
  ExportFailed,
  { readonly brand: unique symbol }
>()("ExportFailed", { message: Schema.String }) {}

type ArchiveEntry = Zip.ContentEntry | Zip.Entry<PlatformError>;

export const lstatRegularFileOrDirectory = (
  fs: FileSystem.FileSystem,
  source: string,
  label: string
) =>
  fs.lstat(source).pipe(
    Effect.filterOrFail(
      (info) => isDirectory(info.type) || isFile(info.type),
      () =>
        new ExportFailed({ message: `Not a regular export artifact: ${label}` })
    )
  );

const zipDeadline = Duration.minutes(2);

export const zipRegularFileTree = Effect.fn("Directorate.writeArchive")(
  function* zipRegularFileTree(
    root: string,
    destination: string,
    entries: readonly string[]
  ) {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;

    const archiveRegularFileOrDirectory = (
      name: string
    ): Stream.Stream<ArchiveEntry, PlatformError | ExportFailed> =>
      Stream.unwrap(
        Effect.gen(function* readArchiveEntryWithoutFollowingLinks() {
          const source = paths.join(root, name);
          const info = yield* lstatRegularFileOrDirectory(fs, source, name);
          const mtime = Option.getOrUndefined(info.mtime);

          if (isDirectory(info.type)) {
            const children = yield* fs.readDirectory(source);

            return Stream.make(Zip.directory(name, { mtime })).pipe(
              Stream.concat(
                Stream.fromIterable(children.toSorted()).pipe(
                  Stream.flatMap((child) =>
                    archiveRegularFileOrDirectory(`${name}/${child}`)
                  )
                )
              )
            );
          }

          return Stream.make(
            Zip.fileStream(name, fs.stream(source), {
              mtime,
              size: Option.getOrUndefined(ByteSize.toNumber(info.size)),
            })
          );
        })
      );

    return yield* Stream.fromIterable(entries).pipe(
      Stream.flatMap(archiveRegularFileOrDirectory),
      Stream.pipeThroughChannel(
        Zip.encode<PlatformError | ExportFailed, unknown, ArchiveEntry>()
      ),
      Stream.catchTag("ZipError", (cause) =>
        Stream.fail(
          new ExportFailed({
            message: `Cannot create export archive: ${cause.message}`,
          })
        )
      ),
      Stream.withSpan("Directorate.archiveBytes"),
      Stream.run(fs.sink(destination, { flag: "wx", mode: 0o600 }))
    );
  },
  Effect.timeoutOrElse({
    duration: zipDeadline,
    orElse: () =>
      Effect.fail(
        new ExportFailed({
          message: "Creating the export archive timed out after 2 minutes",
        })
      ),
  })
);

export const publishFinishedArchive = Effect.fnUntraced(
  function* publishFinishedArchive(
    id: SealId,
    output: string,
    staging: string
  ) {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const zip = paths.join(staging, "archive.zip");
    yield* zipRegularFileTree(staging, zip, [
      "manifest.json",
      "seal",
      "sessions",
    ]);

    const archive = paths.join(
      output,
      `${id}-${paths.basename(staging).slice(".export-".length)}.zip`
    );

    yield* fs.link(zip, archive);

    return archive;
  }
);
