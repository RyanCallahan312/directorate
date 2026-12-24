import { Context, Effect, FileSystem, Function, Path } from "effect";

import { isDirectory } from "#platform/platform.ts";
import type { RecordFiles } from "#records/record-files.ts";
import type { Seal } from "#seal/record.ts";

export const diffName = (gen: number) =>
  gen ? `diff.g${gen}.patch` : "diff.patch";

export const snapshotName = (gen: number) =>
  gen ? `snapshot.g${gen}` : "snapshot";

const baseName = (gen: number) => (gen ? `base.g${gen}` : "base");

const GENERATION =
  /^(?:diff(?:\.g(?<diff>\d+))?\.patch|(?:base|snapshot)(?:\.g(?<snapshot>\d+))?)$/u;

export const generationOf = (name: string) => {
  const groups = GENERATION.exec(name)?.groups;

  return groups && Number(groups["diff"] ?? groups["snapshot"] ?? 0);
};

const snapshotWriter = (
  fs: FileSystem.FileSystem,
  paths: Path.Path,
  snapDir: (seal: Seal) => string
) =>
  Effect.fn("Records.writeSnapshot")(function* writeSnapshot(
    seal: Seal,
    path: string,
    buf: Uint8Array
  ) {
    const dir = snapDir(seal);
    const dest = paths.join(dir, path);

    for (
      let p = paths.dirname(dest);
      p.length > dir.length;
      p = paths.dirname(p)
    ) {
      const st = yield* fs
        .lstat(p)
        .pipe(Effect.orElseSucceed(Function.constUndefined));

      if (st && !isDirectory(st.type)) {
        yield* fs.remove(p, { force: true });
      }
    }

    yield* fs.makeDirectory(paths.dirname(dest), { recursive: true });

    if (
      isDirectory(
        (yield* fs
          .lstat(dest)
          .pipe(Effect.orElseSucceed(Function.constUndefined)))?.type
      )
    ) {
      yield* fs.remove(dest, { force: true, recursive: true });
    }

    yield* fs.writeFile(dest, buf);
  });

export const captureArtifactsOf = Effect.fn("Directorate.captureArtifactsOf")(
  function* captureArtifacts({ file }: RecordFiles) {
    const snapDir = (seal: Pick<Seal, "id" | "gen">) =>
      file(seal.id, snapshotName(seal.gen));

    const baseDir = (seal: Seal) => file(seal.id, baseName(seal.gen));

    const diffFile = (seal: Pick<Seal, "id" | "gen">) =>
      file(seal.id, diffName(seal.gen));

    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;

    const readDiff = (seal: Seal) => fs.readFileString(diffFile(seal));

    const writeDiff = (seal: Seal, text: string) =>
      fs.writeFileString(diffFile(seal), text);

    const resetSnapshot = (seal: Seal) =>
      fs
        .remove(baseDir(seal), { force: true, recursive: true })
        .pipe(
          Effect.andThen(
            fs.remove(snapDir(seal), { force: true, recursive: true })
          ),
          Effect.andThen(fs.makeDirectory(snapDir(seal), { recursive: true }))
        );

    const readSnapshot = (seal: Seal, path: string) =>
      fs
        .readFile(paths.join(snapDir(seal), path))
        .pipe(Effect.orElseSucceed(Function.constUndefined));

    const dropSnapshot = (seal: Seal, path: string) =>
      fs.remove(paths.join(snapDir(seal), path), { force: true });

    return {
      diffFile,
      snapDir,
      baseDir,
      dropSnapshot,
      readDiff,
      readBase: (seal: Seal, path: string) =>
        fs
          .readFile(paths.join(baseDir(seal), path))
          .pipe(Effect.orElseSucceed(Function.constUndefined)),
      writeBase: snapshotWriter(fs, paths, baseDir),
      readSnapshot,
      resetSnapshot,
      writeDiff,
      writeSnapshot: snapshotWriter(fs, paths, snapDir),
    };
  }
);

export class CaptureArtifacts extends Context.Service<
  CaptureArtifacts,
  Effect.Success<ReturnType<typeof captureArtifactsOf>>
>()("directorate/CaptureArtifacts") {}
