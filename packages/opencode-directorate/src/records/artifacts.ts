import { Context, Effect, FileSystem, Function, Path } from "effect";

import { isDirectory } from "../platform/platform.ts";
import type { Seal } from "../seal/record.ts";
import type { RecordFiles } from "./record-files.ts";

/** A generation's diff: diff.patch for the first, diff.g<N>.patch after a refresh. */
export const diffName = (gen: number) =>
  gen ? `diff.g${gen}.patch` : "diff.patch";

/** A generation's snapshot directory: snapshot for the first, snapshot.g<N> after a refresh. */
export const snapshotName = (gen: number) =>
  gen ? `snapshot.g${gen}` : "snapshot";

const GENERATION =
  /^(?:diff(?:\.g(?<diff>\d+))?\.patch|snapshot(?:\.g(?<snapshot>\d+))?)$/u;

/** The generation a diffName or snapshotName names; undefined for other names. */
export const generationOf = (name: string) => {
  const groups = GENERATION.exec(name)?.groups;

  return groups && Number(groups.diff ?? groups.snapshot ?? 0);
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

export const captureArtifactsOf = ({ file }: RecordFiles) => {
  const snapDir = (seal: Pick<Seal, "id" | "gen">) =>
    file(seal.id, snapshotName(seal.gen));

  /** The diff of the seal's current generation; earlier generations stay beside it. */
  const diffFile = (seal: Pick<Seal, "id" | "gen">) =>
    file(seal.id, diffName(seal.gen));

  return Effect.gen(function* captureArtifacts() {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;

    const readDiff = (seal: Seal) => fs.readFileString(diffFile(seal));

    const writeDiff = (seal: Seal, text: string) =>
      fs.writeFileString(diffFile(seal), text);

    const resetSnapshot = (seal: Seal) =>
      fs
        .remove(snapDir(seal), { force: true, recursive: true })
        .pipe(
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
      dropSnapshot,
      readDiff,
      readSnapshot,
      resetSnapshot,
      writeDiff,
      writeSnapshot: snapshotWriter(fs, paths, snapDir),
    };
  });
};

export class CaptureArtifacts extends Context.Service<
  CaptureArtifacts,
  Effect.Success<ReturnType<typeof captureArtifactsOf>>
>()("directorate/CaptureArtifacts") {}
