import { Effect, FileSystem, Path, Predicate } from "effect";

import { isDirectory, isFile } from "../platform/platform.ts";
import type { Seal } from "../seal/record.ts";
import { isOwnerMark } from "../seal/region.ts";
import type { SealId } from "../seal/seal-id.ts";
import { ActiveSeal } from "./active-seal.ts";
import { ExportFailed } from "./archive.ts";
import {
  diffName,
  generationOf,
  isRecordFile,
  Records,
  snapshotName,
} from "./repository.ts";

const copyArtifact: (
  source: string,
  dest: string
) => Effect.Effect<void, Error, FileSystem.FileSystem | Path.Path> =
  Effect.fnUntraced(function* copyEntry(source, dest) {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const { type } = yield* fs.lstat(source);

    if (isFile(type)) {
      return yield* fs.copyFile(source, dest);
    }

    if (!isDirectory(type)) {
      return yield* new ExportFailed({
        message: `Not a regular export artifact: ${source}`,
      });
    }

    yield* fs.makeDirectory(dest);
    const names = yield* fs.readDirectory(source);
    yield* Effect.forEach(
      names,
      (name) => copyArtifact(paths.join(source, name), paths.join(dest, name)),
      { discard: true }
    );
  });

const committedArtifact = (name: string, generation: number) => {
  const gen = generationOf(name);

  return gen === undefined ? isRecordFile(name) : gen <= generation;
};

// Owners' reads are recorded as "owner" (seal/tools.ts); the owner sessions are already listed above.
const sessionIdsForExport = (seal: Seal) => [
  ...new Set(
    [
      seal.ownerSession,
      ...(seal.previousOwnerSessions ?? []),
      ...seal.children.map((child) => child.session),
      ...seal.regions.flatMap((region) =>
        region.readBy.flatMap((reader) => (isOwnerMark(reader) ? [] : [reader]))
      ),
    ].filter(Predicate.isNotUndefined)
  ),
];

const missingExpectedArtifacts = (seal: Seal, files: readonly string[]) =>
  [
    "ledger.json",
    diffName(seal.gen),
    ...(seal.pinsCommit ? [] : [snapshotName(seal.gen)]),
    ...(seal.reportedAt ? ["report.md"] : []),
  ].filter((name) => !files.includes(name));

export const copyReview = Effect.fn("Directorate.copyReview")(
  function* copyReview(id: SealId, staging: string) {
    const store = yield* Records;
    const sessions = yield* ActiveSeal;
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const source = paths.join(store.root, id);

    if (!isDirectory((yield* fs.lstat(source)).type)) {
      return yield* new ExportFailed({
        message: `Not a seal directory: ${source}`,
      });
    }

    const artifacts = paths.join(staging, "seal");
    yield* fs.makeDirectory(artifacts);

    const copyCommittedArtifacts = Effect.gen(
      function* copyCommittedArtifacts() {
        const saved = yield* store.load(id);

        const names = (yield* fs.readDirectory(source))
          .filter((name) => committedArtifact(name, saved.gen))
          .toSorted();

        yield* Effect.forEach(
          names,
          (name) =>
            copyArtifact(paths.join(source, name), paths.join(artifacts, name)),
          { discard: true }
        );

        return { files: names, seal: saved };
      }
    );

    const { seal, files } = yield* sessions.quiesced(
      id,
      copyCommittedArtifacts
    );

    return {
      artifacts: files.map((name) => `seal/${name}`),
      missingArtifacts: missingExpectedArtifacts(seal, files),
      reported: Boolean(seal.reportedAt),
      runsWithoutSession: seal.children
        .filter((child) => !child.session)
        .map((child) => child.call),
      seal: id,
      sessionIds: sessionIdsForExport(seal),
    };
  }
);
