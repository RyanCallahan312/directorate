import { fileURLToPath } from "node:url";

import { API } from "typescript/sync";

import { packageRoot } from "./source-paths.ts";

let lintCompiler: API | undefined;

export const startLintCompiler = () => {
  // TypeScript closes its unref'ed child when the lint process exits.
  lintCompiler ??= new API({ cwd: fileURLToPath(packageRoot) });
};

export const withLintCompiler = <T>(cwd: string, run: (api: API) => T): T => {
  if (lintCompiler) {
    return run(lintCompiler);
  }

  using api = new API({ cwd });

  return run(api);
};
