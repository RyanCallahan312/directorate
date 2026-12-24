import { Context, Effect, Exit, FileSystem, Layer } from "effect";

import { CaptureArtifacts, captureArtifactsOf } from "#records/artifacts.ts";
import { RecordDiscovery, discoveryOf } from "#records/discovery.ts";
import { journalFile, journalOf, verifySealId } from "#records/journal.ts";
import { ReportReader, reportPublicationOf } from "#records/publication.ts";
import { readsOf } from "#records/reads.ts";
import { openRecordFiles } from "#records/record-files.ts";
import type { RecordFiles } from "#records/record-files.ts";
import type { Revision } from "#seal/door.ts";
import type { DeltaNode } from "#seal/graph.ts";
import type { SealId } from "#seal/seal-id.ts";

export { diffName, generationOf, snapshotName } from "#records/artifacts.ts";

export { isRecordFile } from "#records/discovery.ts";

export { emptyLedger } from "#records/reads.ts";

export { sealIdOf } from "#records/record-errors.ts";

export { replacer } from "#records/record-files.ts";

export { sameVersion, StoreVersion } from "#records/version.ts";

const createReview =
  (fs: FileSystem.FileSystem, { file, root }: RecordFiles) =>
  <A, E, R>(id: SealId, body: Effect.Effect<A, E, R>) =>
    fs.makeDirectory(root, { mode: 0o700, recursive: true }).pipe(
      Effect.andThen(
        Effect.acquireUseRelease(
          fs.makeDirectory(file(id), { mode: 0o700 }),
          () => body,
          (_, exit) =>
            Exit.isSuccess(exit)
              ? Effect.void
              : Effect.all(
                  [
                    fs.exists(file(id, "seal.json")),
                    fs.exists(file(id, journalFile)),
                  ],
                  { concurrency: 2 }
                ).pipe(
                  Effect.flatMap((committed) =>
                    committed.some(Boolean)
                      ? Effect.void
                      : fs.remove(file(id), { force: true, recursive: true })
                  ),
                  Effect.orDie
                )
        )
      )
    );

const LINEAGE_MAX_NODES = 64;

const lineageOf = (load: ReturnType<typeof readsOf>["load"]) => {
  const nodeOf = (id: SealId) =>
    load(id).pipe(
      Effect.map((seal) => seal.delta),
      Effect.catchTag("SealNotFound", () => Effect.undefined)
    );

  return Effect.fn("Records.lineage")(function* lineage(id: SealId) {
    const nodes: DeltaNode[] = [];
    let node = yield* nodeOf(id);

    while (node !== undefined && nodes.length < LINEAGE_MAX_NODES) {
      nodes.push(node);
      node = node.parent === undefined ? undefined : yield* nodeOf(node.parent);
    }

    return nodes;
  });
};

const make = Effect.gen(function* make() {
  const fs = yield* FileSystem.FileSystem;
  const files = yield* openRecordFiles;
  const journal = journalOf(fs, files);
  const { publish, readReport } = reportPublicationOf(fs, files, journal);
  const reads = readsOf(fs, files, journal);
  const discovery = yield* discoveryOf(files, reads);
  const artifacts = yield* captureArtifactsOf(files);

  const commit = Effect.fn("Records.commit")(function* commit(
    id: SealId,
    revision: Revision<unknown>
  ) {
    if (revision.seal) {
      yield* verifySealId(id, revision.seal);
    }

    if (revision.report !== undefined) {
      yield* publish(revision.seal, revision.report);
    } else if (revision.seal && revision.ledger) {
      yield* journal.saveBoth(revision.seal, revision.ledger);
    } else if (revision.ledger) {
      yield* journal.saveLedger(id, revision.ledger);
    } else if (revision.seal) {
      yield* journal.save(revision.seal);
    }

    const versionAfterRevision = yield* reads.version(id);

    return versionAfterRevision;
  }, Effect.uninterruptible);

  return {
    artifacts,
    discovery,
    records: { ...reads, lineage: lineageOf(reads.load), root: files.root },
    revisions: { commit },
    creation: { create: createReview(fs, files) },
    settlement: { settle: journal.applyPendingJournal },
    reportReader: { readReport },
  };
});

type Repository = Effect.Success<typeof make>;

export class RecordCommit extends Context.Service<
  RecordCommit,
  Repository["revisions"]
>()("directorate/RecordCommit") {}

export class RecordCreation extends Context.Service<
  RecordCreation,
  Repository["creation"]
>()("directorate/RecordCreation") {}

export class RecordSettlement extends Context.Service<
  RecordSettlement,
  Repository["settlement"]
>()("directorate/RecordSettlement") {}

export class Records extends Context.Service<Records, Repository["records"]>()(
  "directorate/Records"
) {
  static readonly services = Layer.effectContext(
    make.pipe(
      Effect.map((repository) =>
        Context.make(Records, repository.records).pipe(
          Context.add(CaptureArtifacts, repository.artifacts),
          Context.add(RecordDiscovery, repository.discovery),
          Context.add(RecordCommit, repository.revisions),
          Context.add(RecordCreation, repository.creation),
          Context.add(RecordSettlement, repository.settlement),
          Context.add(ReportReader, repository.reportReader)
        )
      )
    )
  );
}
