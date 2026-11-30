import { citationResolver } from "../../packages/opencode-directorate/test/ci/atlas-citations.ts";
import type { CitationKind } from "../../packages/opencode-directorate/test/ci/atlas-citations.ts";
import type { Citation } from "./ownership-rules.ts";

export { isModule } from "../../packages/opencode-directorate/test/ci/atlas-citations.ts";

export const requireTracked = (
  files: ReadonlySet<string>,
  file: string,
  from: string
) => {
  if (!files.has(file)) {
    throw new Error(
      `${from}: ${file} is not tracked. Stage it or update the reference.`
    );
  }

  return file;
};

export const ownershipCitations = (
  files: ReadonlySet<string>,
  read: (file: string) => string
) => {
  let resolve: ReturnType<typeof citationResolver> | undefined;

  return (kind: CitationKind, chart: string): Citation[] => {
    resolve ??= citationResolver(files, read);

    return [
      ...new Map(
        resolve(kind, chart).map(({ anchor, file }) => [
          anchor,
          { anchor, file },
        ])
      ).values(),
    ];
  };
};
