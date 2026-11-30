import path from "node:path";

import type { Project } from "typescript/unstable/sync";

import { semanticFiles } from "./architecture-semantic-project.ts";
import { sealWrites } from "./architecture-semantic-seal.ts";
import { snapshotReads } from "./architecture-semantic-snapshots.ts";
import { actorWaits, askCycles } from "./architecture-semantic-waits.ts";

export const observeSemanticArchitecture = (
  project: Project,
  sourceRoot: string
) => {
  const files = semanticFiles(project, sourceRoot);

  return {
    askCycles: askCycles(),
    asks: actorWaits(project, sourceRoot, files),
    sealWrites: sealWrites(project, sourceRoot, files),
    snapshots: snapshotReads(project, sourceRoot, files),
  };
};

export const observePackageArchitecture = (
  project: Project,
  packageRoot: string
) => observeSemanticArchitecture(project, path.join(packageRoot, "src"));
