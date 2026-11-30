import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test } from "node:test";

import { createVirtualFileSystem } from "typescript/unstable/fs";
import { API } from "typescript/unstable/sync";

test("closing overlapping native compiler sessions drains and reaps every child", async (t) => {
  const { spawn } = childProcess;
  const exits: ReturnType<typeof once>[] = [];
  const signalAttempts: number[] = [];

  const observer = t.mock.method(
    childProcess,
    "spawn",
    (...args: Parameters<typeof spawn>) => {
      const child = spawn(...args);
      const kill = t.mock.method(child, "kill");

      exits.push(once(child, "close"));
      child.once("close", () => {
        signalAttempts.push(kill.mock.callCount());
      });

      return child;
    }
  );

  syncBuiltinESMExports();

  const cwd = process.cwd().split(path.sep).join("/");
  const config = path.posix.join(cwd, "lifecycle.tsconfig.json");
  const file = path.posix.join(cwd, "lifecycle.ts");

  const fs = createVirtualFileSystem({
    [config]:
      '{"compilerOptions":{"noLib":true,"types":[]},"files":["lifecycle.ts"]}',
    [file]: 'export const value: number = "not a number";',
  });

  const sessions: API[] = [];

  try {
    for (let index = 0; index < 8; index += 1) {
      const api = new API({ cwd, fs });

      sessions.push(api);

      const program = api
        .updateSnapshot({ openProjects: [config] })
        .getProject(config)?.program;

      assert.ok(program);
      assert.deepEqual(
        program.getSemanticDiagnostics(file).map(({ code }) => code),
        [2322]
      );
    }
  } finally {
    observer.mock.restore();
    syncBuiltinESMExports();

    for (const api of sessions) {
      api.close();
    }
  }

  assert.equal(exits.length, sessions.length);
  assert.deepEqual(
    await Promise.all(exits),
    sessions.map(() => [0, null])
  );
  assert.deepEqual(
    signalAttempts,
    sessions.map(() => 0)
  );
});
