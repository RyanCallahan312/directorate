import { Context, Effect, FileSystem } from "effect";

import { IO_CONCURRENCY } from "../platform/platform.ts";
import type { Seal } from "../seal/record.ts";
import type { SealId } from "../seal/seal-id.ts";
import { knownReviewIds } from "./discovery.ts";
import type { RecordFiles } from "./record-files.ts";
import type { RecordWrites } from "./writes.ts";

const EPILOGUE_OWED = "epilogue.owed";

export const reportPublicationOf = (
  { file, root, writeText }: RecordFiles,
  { applyPendingJournal, save: saveReportedSeal }: RecordWrites["Service"]
) => {
  /** The report and its reported seal, written together, once any unfinished pair commit is finished. */
  const publish = (s: Seal, md: string) =>
    applyPendingJournal(s.id).pipe(
      Effect.andThen(writeText(file(s.id, EPILOGUE_OWED), "")),
      Effect.andThen(writeText(file(s.id, "report.md"), md)),
      Effect.andThen(saveReportedSeal(s)),
      Effect.uninterruptible
    );

  return Effect.gen(function* publication() {
    const fs = yield* FileSystem.FileSystem;

    /** The saved report of a reported seal. */
    const readReport = (id: SealId) =>
      fs
        .readFileString(file(id, "report.md"))
        .pipe(
          Effect.orElseSucceed(
            () => `${id} was reported, but its report file is missing.`
          )
        );

    const epilogueDone = (id: SealId) =>
      fs.remove(file(id, EPILOGUE_OWED), { force: true });

    /** The seals whose filing's epilogue is owed: published, and not finished since. */
    const owedEpilogues = knownReviewIds(fs, root).pipe(
      Effect.flatMap((all) =>
        Effect.filter(
          all,
          (id) =>
            fs
              .exists(file(id, EPILOGUE_OWED))
              .pipe(Effect.orElseSucceed(() => false)),
          { concurrency: IO_CONCURRENCY }
        )
      )
    );

    return { epilogueDone, owedEpilogues, publish, readReport };
  });
};

export class ReportPublication extends Context.Service<
  ReportPublication,
  Effect.Success<ReturnType<typeof reportPublicationOf>>
>()("directorate/ReportPublication") {}
