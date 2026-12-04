import path from "node:path";

import { API } from "typescript/async";
import type { CreateSnapshotParams, Project, Snapshot } from "typescript/async";

interface SharedEntry {
  readonly api: API;
  readonly project: Project;
  readonly snapshot: Snapshot;
}

interface SharedProject {
  readonly pending: Promise<SharedEntry>;
  users: number;
}

const sharedProjects = new Map<string, SharedProject>();

const closeProject = async ({ api, snapshot }: SharedEntry) => {
  try {
    await snapshot.dispose();
  } finally {
    await api.close();
  }
};

const openProject = async (
  packageRoot: string,
  fileSystem?: CreateSnapshotParams["fileSystem"]
): Promise<SharedEntry> => {
  const config = path.join(packageRoot, "tsconfig.json");
  const api = new API({ cwd: packageRoot });

  try {
    const snapshot = await api.createSnapshot({
      fileSystem,
      openProjects: [config],
    });

    const project = await snapshot.getConfiguredProject(config);

    if (project === undefined) {
      await snapshot.dispose();
      throw new Error(`TypeScript project not found: ${config}`);
    }

    return { api, project, snapshot };
  } catch (error) {
    await api.close();
    throw error;
  }
};

export const withTypeScriptProject = async <T>(
  packageRoot: string,
  check: (project: Project) => Promise<T> | T,
  fileSystem?: CreateSnapshotParams["fileSystem"]
): Promise<T> => {
  if (
    fileSystem === undefined &&
    process.env.DIRECTORATE_SHARED_TS_PROJECT === "1"
  ) {
    const key = path.resolve(packageRoot);
    let shared = sharedProjects.get(key);

    if (shared === undefined) {
      shared = { pending: openProject(packageRoot), users: 0 };
      sharedProjects.set(key, shared);
    }

    shared.users += 1;

    try {
      const entry = await shared.pending;

      return await check(entry.project);
    } finally {
      shared.users -= 1;

      if (shared.users === 0) {
        sharedProjects.delete(key);
        const entry = await shared.pending.catch(() => null);

        if (entry !== null) {
          await closeProject(entry);
        }
      }
    }
  }

  const entry = await openProject(packageRoot, fileSystem);

  try {
    return await check(entry.project);
  } finally {
    await closeProject(entry);
  }
};
