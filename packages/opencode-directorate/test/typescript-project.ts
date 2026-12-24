import { ChildProcess } from "node:child_process";
import { once } from "node:events";
import path from "node:path";

import { Predicate, Schema } from "effect";
import { API } from "tsrs/async";
import type { CreateSnapshotParams, Project, Snapshot } from "tsrs/async";

interface ProjectSnapshot {
  readonly project: Project;
  readonly snapshot: Snapshot;
}

interface SharedCompiler {
  readonly api: API;
  baseline?: Promise<ProjectSnapshot>;
}

const sharedCompilers = new Map<string, SharedCompiler>();

const compilerChild = (api: API): ChildProcess | undefined => {
  // The pinned TypeScript API keeps its spawned child on the internal client.
  if (
    "client" in api &&
    Predicate.isObject(api.client) &&
    "process" in api.client &&
    Schema.is(Schema.instanceOf(ChildProcess))(api.client["process"])
  ) {
    return api.client["process"];
  }

  return undefined;
};

export const disposeSharedProjects = async () => {
  const compilers = [...sharedCompilers.values()];
  sharedCompilers.clear();
  await Promise.all(
    compilers.map(async ({ api }) => {
      // The native API closes stdin but does not wait for its child to exit.
      // Bun's test runner can exit immediately after the last hook.
      const child = compilerChild(api);

      const exited =
        child?.pid !== undefined &&
        child.exitCode === null &&
        child.signalCode === null
          ? once(child, "exit")
          : undefined;

      try {
        await api.close();
      } finally {
        await exited;
      }
    })
  );
};

const openProject = async (
  api: API,
  config: string,
  fileSystem?: CreateSnapshotParams["fileSystem"]
): Promise<ProjectSnapshot> => {
  const snapshot = await api.createSnapshot({
    fileSystem,
    openProjects: [config],
  });

  try {
    const project = snapshot.getConfiguredProject(config);

    if (project === undefined) {
      throw new Error(`TypeScript project not found: ${config}`);
    }

    return { project, snapshot };
  } catch (error) {
    await snapshot.dispose();
    throw error;
  }
};

export const withTypeScriptProject = async <T>(
  packageRoot: string,
  check: (project: Project) => Promise<T> | T,
  fileSystem?: CreateSnapshotParams["fileSystem"]
): Promise<T> => {
  const root = path.resolve(packageRoot);
  const config = path.join(root, "tsconfig.json");

  const useSnapshot = async (api: API) => {
    const { project, snapshot } = await openProject(api, config, fileSystem);

    try {
      return await check(project);
    } finally {
      await snapshot.dispose();
    }
  };

  if (process.env["DIRECTORATE_SHARED_TS_PROJECT"] !== "1") {
    await using api = new API({ cwd: root });

    return await useSnapshot(api);
  }

  let shared = sharedCompilers.get(root);

  if (shared === undefined) {
    shared = { api: new API({ cwd: root }) };
    sharedCompilers.set(root, shared);
  }

  if (fileSystem === undefined) {
    shared.baseline ??= openProject(shared.api, config);
    const { project } = await shared.baseline;

    return await check(project);
  }

  return await useSnapshot(shared.api);
};
