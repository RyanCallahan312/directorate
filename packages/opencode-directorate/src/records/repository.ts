import { Context, Effect, Exit, FileSystem, Layer } from "effect";

import type { Revision } from "../seal/door.ts";
import type { SealId } from "../seal/seal-id.ts";
import { CaptureArtifacts, captureArtifactsOf } from "./artifacts.ts";
import { RecordDiscovery, discoveryOf } from "./discovery.ts";
import { journalFile, journalOf } from "./journal.ts";
import { ReportPublication, reportPublicationOf } from "./publication.ts";
import { readsOf } from "./reads.ts";
import { openRecordFiles } from "./record-files.ts";
import type { RecordFiles } from "./record-files.ts";
import { RecordWrites, writesOf } from "./writes.ts";

export { diffName, generationOf, snapshotName } from "./artifacts.ts";

export { isRecordFile } from "./discovery.ts";

export { emptyLedger } from "./reads.ts";

export { sealIdOf } from "./record-errors.ts";

export { replacer } from "./record-files.ts";

export { sameVersion, StoreVersion } from "./version.ts";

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

const make = Effect.gen(function* make() {
  const fs = yield* FileSystem.FileSystem;
  const files = yield* openRecordFiles;
  const journal = journalOf(fs, files);
  const writes = writesOf(files, journal);
  const publication = yield* reportPublicationOf(files, writes);
  const reads = yield* readsOf(files, journal);
  const discovery = yield* discoveryOf(files, reads);
  const artifacts = yield* captureArtifactsOf(files);

  /**
   * Writes what a revision changed as one operation, the rule the door saves by: a report with its reported seal is
   * published; a seal and ledger are committed as a pair; either alone is saved alone; nothing is no write. Returns the
   * store version after the write. The review's one live writer serializes its commits. Uninterruptible,
   * so a stopping writer finishes the write it started and adopts only what was committed.
   */
  const commit = Effect.fn("Records.commit")(function* commit(
    id: SealId,
    revision: Revision<unknown>
  ) {
    if (revision.report !== undefined) {
      yield* publication.publish(revision.seal, revision.report);
    } else if (revision.seal && revision.ledger) {
      yield* writes.saveBoth(revision.seal, revision.ledger);
    } else if (revision.ledger) {
      yield* writes.saveLedger(id, revision.ledger);
    } else if (revision.seal) {
      yield* writes.save(revision.seal);
    }

    return yield* reads.version(id);
  }, Effect.uninterruptible);

  const records = {
    ...reads,
    commit,
    create: createReview(fs, files),
    root: files.root,
    save: writes.save,
    saveBoth: writes.saveBoth,
    saveLedger: writes.saveLedger,
    settle: writes.applyPendingJournal,
  };

  return { artifacts, discovery, publication, records, writes };
});

export class Records extends Context.Service<
  Records,
  Effect.Success<typeof make>["records"]
>()("directorate/Records") {
  static readonly layer = Layer.effectContext(
    make.pipe(
      Effect.map(({ artifacts, discovery, publication, records, writes }) =>
        Context.make(Records, records).pipe(
          Context.add(CaptureArtifacts, artifacts),
          Context.add(RecordDiscovery, discovery),
          Context.add(ReportPublication, publication),
          Context.add(RecordWrites, writes)
        )
      )
    )
  );
}
