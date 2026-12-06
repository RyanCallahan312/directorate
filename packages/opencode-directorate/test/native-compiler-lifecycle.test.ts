import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

import { Effect, Schedule } from "effect";
import { API } from "typescript/async";
import { createFileSystem } from "typescript/fs";

const requireFromHere = createRequire(import.meta.url);

const nativeTscBinary = () => {
  const fromTs = createRequire(
    requireFromHere.resolve("typescript/package.json")
  );

  const pkg = fromTs.resolve(
    `@typescript/typescript-${process.platform}-${process.arch}/package.json`
  );

  return path.join(
    path.dirname(pkg),
    "lib",
    process.platform === "win32" ? "tsc.exe" : "tsc"
  );
};

const isAlive = (pid: number) => {
  const result = Bun.spawnSync(["/bin/ps", "-o", "pid=", "-p", String(pid)], {
    stderr: "ignore",
    stdout: "pipe",
  });

  return result.exitCode === 0 && result.stdout.toString().trim() !== "";
};

const waitForExit = async (pid: number) => {
  const exited = await Effect.runPromise(
    Effect.sync(() => !isAlive(pid)).pipe(
      Effect.repeat({
        schedule: Schedule.spaced(10),
        times: 200,
        until: (hasExited) => hasExited,
      })
    )
  );

  if (!exited) {
    assert.fail(`compiler child ${pid} still alive after close`);
  }
};

test("closing overlapping native compiler sessions reaps every child", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "directorate-ts-lifecycle-"));
  const pidFile = path.join(dir, "pids.txt");
  const wrapper = path.join(dir, "tsc-wrapper.sh");
  const binary = nativeTscBinary();
  const quotedBinary = `'${binary.replaceAll("'", "'\\''")}'`;
  const quotedPids = `'${pidFile.replaceAll("'", "'\\''")}'`;

  writeFileSync(
    wrapper,
    `#!/bin/sh\necho $$ >> ${quotedPids}\nexec ${quotedBinary} "$@"\n`
  );
  chmodSync(wrapper, 0o700);

  const cwd = process.cwd().split(path.sep).join("/");
  const config = path.posix.join(cwd, "lifecycle.tsconfig.json");
  const file = path.posix.join(cwd, "lifecycle.ts");

  const fileSystem = createFileSystem([
    [
      config,
      '{"compilerOptions":{"noLib":true,"types":[]},"files":["lifecycle.ts"]}',
    ],
    [file, 'export const value: number = "not a number";'],
  ]);

  const sessions: API[] = [];

  try {
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        const api = new API({ cwd, tsserverPath: wrapper });
        sessions.push(api);

        await using snapshot = await api.createSnapshot({
          fileSystem,
          openProjects: [config],
        });

        const project = await snapshot.getConfiguredProject(config);
        assert.ok(project);

        const diagnostics = await project.program.getSemanticDiagnostics(file);

        assert.deepEqual(
          diagnostics.map(({ code }) => code),
          [2322]
        );
      })
    );

    await Promise.all(sessions.map((api) => api.close()));

    const pids = readFileSync(pidFile, "utf-8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(Number);

    assert.equal(pids.length, sessions.length);
    await Promise.all(pids.map((pid) => waitForExit(pid)));
  } finally {
    await Promise.all(sessions.map((api) => api.close()));
    rmSync(dir, { force: true, recursive: true });
  }
});
