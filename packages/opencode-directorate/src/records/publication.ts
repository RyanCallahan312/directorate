import { Context, Effect } from "effect";
import type { FileSystem } from "effect";

import type { journalOf } from "#records/journal.ts";
import type { RecordFiles } from "#records/record-files.ts";
import type { Seal } from "#seal/record.ts";
import type { SealId } from "#seal/seal-id.ts";

export const reportPublicationOf = (
  fs: FileSystem.FileSystem,
  { file, writeText }: RecordFiles,
  { applyPendingJournal, writeSeal }: ReturnType<typeof journalOf>
) => {
  const publish = (seal: Seal, md: string) =>
    applyPendingJournal(seal.id).pipe(
      Effect.andThen(writeText(file(seal.id, "report.md"), md)),
      Effect.andThen(writeSeal(seal)),
      Effect.uninterruptible
    );

  /**
   * The Directive filed for `id`. A report file that cannot be read reads as a notice saying so, so the wait, the
   * filing reply, and the caller's relay each hand on a useful answer rather than a marker or nothing.
   */
  const readReport = (id: SealId) =>
    fs
      .readFileString(file(id, "report.md"))
      .pipe(
        Effect.orElseSucceed(
          () => `${id} was reported, but its report file is missing.`
        )
      );

  return { publish, readReport };
};

export class ReportReader extends Context.Service<
  ReportReader,
  Pick<ReturnType<typeof reportPublicationOf>, "readReport">
>()("directorate/ReportReader") {}
