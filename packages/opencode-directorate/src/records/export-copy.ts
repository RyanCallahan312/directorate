import { Effect, FileSystem, Path, Predicate, Schema } from "effect";

import { isDirectory, isFile } from "#platform/platform.ts";
import { ActiveSeal } from "#records/active-seal.ts";
import { ExportFailed, lstatRegularFileOrDirectory } from "#records/archive.ts";
import {
  diffName,
  generationOf,
  isRecordFile,
  Records,
  snapshotName,
} from "#records/repository.ts";
import type { Seal } from "#seal/record.ts";
import { isOwnerMark } from "#seal/region.ts";
import type { SealId } from "#seal/seal-id.ts";

const copyArtifact: (
  source: string,
  dest: string
) => Effect.Effect<void, Error, FileSystem.FileSystem | Path.Path> =
  Effect.fnUntraced(function* copyEntry(source, dest) {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const { type } = yield* lstatRegularFileOrDirectory(fs, source, source);

    if (isFile(type)) {
      return yield* fs.copyFile(source, dest);
    }

    yield* fs.makeDirectory(dest);
    const names = yield* fs.readDirectory(source);
    yield* Effect.forEach(
      names,
      (name) => copyArtifact(paths.join(source, name), paths.join(dest, name)),
      { concurrency: 1, discard: true }
    );

    return yield* Effect.undefined;
  });

const isReportFile = Schema.is(Schema.Literal("report.md"));

const committedArtifact = (name: string, seal: Seal) => {
  if (isReportFile(name)) {
    return seal.reportedAt !== undefined;
  }

  const gen = generationOf(name);

  return gen === undefined ? isRecordFile(name) : gen <= seal.gen;
};

const sessionIdsForExport = (seal: Seal) => {
  const sealItems = seal.previousOwnerSessions ?? [];

  return [
    ...new Set(
      [
        seal.ownerSession,
        ...sealItems,
        ...seal.children.map((child) => child.session),
        ...seal.regions.flatMap((region) =>
          region.readBy.flatMap((reader) =>
            isOwnerMark(reader) ? [] : [reader]
          )
        ),
      ].filter(Predicate.isNotUndefined)
    ),
  ];
};

const missingExpectedArtifacts = (seal: Seal, files: readonly string[]) => {
  const snapshotFiles = seal.pinsCommit ? [] : [snapshotName(seal.gen)];
  const reportFiles = seal.reportedAt ? ["report.md"] : [];

  return [
    "ledger.json",
    diffName(seal.gen),
    ...snapshotFiles,
    ...reportFiles,
  ].filter((name) => !files.includes(name));
};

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
          .filter((name) => committedArtifact(name, saved))
          .toSorted();

        yield* Effect.forEach(
          names,
          (name) =>
            copyArtifact(paths.join(source, name), paths.join(artifacts, name)),
          { concurrency: 1, discard: true }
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
      reported: seal.reportedAt !== undefined,
      runsWithoutSession: seal.children
        .filter((child) => !child.session)
        .map((child) => child.call),
      seal: id,
      sessionIds: sessionIdsForExport(seal),
    };
  }
);
