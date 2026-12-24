import assert from "node:assert/strict";
import path from "node:path";

import type { FreshConsumer } from "./package-fixtures/fresh-consumer.ts";
import { runAsync } from "./process.ts";

export const resolveReleasePython = async () => {
  const { stdout, stderr } = await runAsync(
    [
      "python3",
      "-I",
      "-c",
      "import os, sys; print(os.path.realpath(sys.executable))",
    ],
    { timeout: 10_000 }
  );

  assert.equal(stderr, "");
  const executable = stdout.trim();
  assert.ok(
    path.isAbsolute(executable),
    "Python 3 must be installed for the OpenCode PTY smoke"
  );

  return executable;
};

export const runRealHostRelease = async (
  { directory, env, executable, root }: FreshConsumer,
  python: string
) => {
  const project = path.join(root, "project");
  const config = path.join(project, "opencode.json");
  await Bun.write(config, JSON.stringify({ plugins: [directory] }));

  const launchEnv = {
    ...env,
    OPENCODE_CONFIG: config,
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_PASSWORD: crypto.randomUUID(),
    TERM: "xterm-256color",
  };

  const options = { cwd: project, env: launchEnv };

  const version = await runAsync([executable, "--version"], {
    ...options,
    timeout: 10_000,
  });

  assert.equal(version.stderr, "");

  const host = /^opencode v(?<version>[^\s]+)\n$/u.exec(version.stdout)
    ?.groups?.["version"];

  assert.ok(
    host !== undefined && host !== "",
    `Unrecognized OpenCode version: ${version.stdout}`
  );

  return {
    host,
    smoke: async () => {
      const driver = path.join(
        import.meta.dirname,
        "package-fixtures/opencode-pty.py"
      );

      const { stdout, stderr } = await runAsync(
        [python, "-I", driver, executable, directory],
        { ...options, timeout: 70_000 }
      );

      assert.equal(stderr, "");
      assert.equal(
        stdout,
        "installed command, agent and skill discovery; TUI save, RPC readback, exit action and teardown verified\n"
      );
    },
  };
};
