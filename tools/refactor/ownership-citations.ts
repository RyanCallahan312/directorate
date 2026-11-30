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

const resolvers = new WeakMap<
  (file: string) => string,
  ReturnType<typeof citationResolver>
>();

export const citationsFor = (
  kind: CitationKind,
  chart: string,
  files: ReadonlySet<string>,
  read: (file: string) => string
): Citation[] => {
  // The generator shares one read snapshot for the entire inventory.
  const resolve = resolvers.get(read) ?? citationResolver(files, read);

  resolvers.set(read, resolve);

  return [
    ...new Map(
      resolve(kind, chart).map(({ anchor, file }) => [anchor, { anchor, file }])
    ).values(),
  ];
};
