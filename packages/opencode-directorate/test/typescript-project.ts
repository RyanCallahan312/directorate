import path from "node:path";

import { API } from "typescript/async";
import type { CreateSnapshotParams, Project } from "typescript/async";

export const withTypeScriptProject = async <T>(
  packageRoot: string,
  check: (project: Project) => Promise<T> | T,
  fileSystem?: CreateSnapshotParams["fileSystem"]
): Promise<T> => {
  const config = path.join(packageRoot, "tsconfig.json");
  const api = new API({ cwd: packageRoot });

  try {
    await using snapshot = await api.createSnapshot({
      fileSystem,
      openProjects: [config],
    });

    const project = await snapshot.getConfiguredProject(config);

    if (project === undefined) {
      throw new Error(`TypeScript project not found: ${config}`);
    }

    return await check(project);
  } finally {
    await api.close();
  }
};
