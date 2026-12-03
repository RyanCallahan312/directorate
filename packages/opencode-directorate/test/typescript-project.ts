import path from "node:path";

import { API } from "typescript/unstable/sync";
import type { APIOptions, Project } from "typescript/unstable/sync";

export const withTypeScriptProject = <T>(
  packageRoot: string,
  check: (project: Project) => T,
  fs?: APIOptions["fs"]
): T => {
  const config = path.join(packageRoot, "tsconfig.json");
  const api = new API(fs ? { cwd: packageRoot, fs } : { cwd: packageRoot });

  try {
    using snapshot = api.updateSnapshot({ openProjects: [config] });
    const project = snapshot.getProject(config);

    if (project === undefined) {
      throw new Error(`TypeScript project not found: ${config}`);
    }

    return check(project);
  } finally {
    api.close();
  }
};
