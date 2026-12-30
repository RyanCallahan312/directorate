import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { Schema } from "effect";

import { isolatedTestEnv } from "../packages/opencode-directorate/test/env.ts";
import { runAsync } from "../packages/opencode-directorate/test/process.ts";
import { assertProcessSafety } from "./process-safety.ts";

const repo = path.resolve(import.meta.dirname, "..");

test("preflight uses the Oxlint rule and parses PTY source without running either fixture", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "process-safety-test-"));
  const script = path.join(root, "holder.ts");
  const pty = path.join(root, "driver.py");
  const files = [script];

  try {
    await writeFile(
      script,
      "export const probe = (pid: number) => process.kill(pid, 0);\n"
    );
    await writeFile(
      pty,
      "def cleanup(child):\n    child.terminate()\n    child.kill()\n"
    );
    assert.doesNotThrow(() => {
      assertProcessSafety(repo, { files, pty });
    });

    await writeFile(
      script,
      'const kill = process.kill;\nexport const stop = (pid: number) => kill(-pid, "SIGKILL");\n'
    );
    assert.throws(() => {
      assertProcessSafety(repo, { files, pty });
    }, /no-manual-test-process-control[\s\S]*owned handle/u);

    await writeFile(
      script,
      "export const probe = (pid: number) => process.kill(pid, 0);\n"
    );

    const unsafeSources = [
      "import os\nstop = os.killpg\n",
      "from os import kill as stop\n",
      'import subprocess\nsubprocess.run(["/bin/sh", "-c", "killall opencode"])\n',
    ];

    await Promise.all(
      unsafeSources.map(async (bad, index) => {
        const unsafePty = path.join(root, `driver-${index}.py`);

        await writeFile(unsafePty, bad);
        assert.throws(() => {
          assertProcessSafety(repo, { files, pty: unsafePty });
        }, /driver-\d+\.py:/u);
      })
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("a child cannot inherit ambient home, settings, lease roots, Git overrides or the real host", async () => {
  const parent = await mkdtemp(path.join(tmpdir(), "isolated-test-env-"));
  const root = path.join(parent, "isolated");
  const outer = `${root}-outside`;
  const settings = path.join(outer, "settings.json");

  try {
    await mkdir(root);
    await mkdir(outer);
    await writeFile(settings, "outer settings");

    const ambient: NodeJS.ProcessEnv = {
      DIRECTORATE_REAL_OPENCODE: path.join(outer, "opencode"),
      DIRECTORATE_SETTINGS: settings,
      DIRECTORATE_STATE_DIR: path.join(outer, "configured"),
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_GLOBAL: path.join(outer, "gitconfig"),
      GIT_CONFIG_KEY_0: "gpg.program",
      GIT_CONFIG_VALUE_0: path.join(outer, "signer"),
      GIT_DIR: outer,
      GIT_SSH_COMMAND: path.join(outer, "ssh"),
      HOME: outer,
      NODE_OPTIONS: "--require outer-bootstrap",
      OPENCODE_CONFIG_DIR: outer,
      PATH: "/usr/bin:/bin",
      TMPDIR: outer,
      XDG_CACHE_HOME: outer,
      XDG_CONFIG_HOME: outer,
      XDG_DATA_HOME: outer,
      XDG_STATE_HOME: path.join(outer, "default"),
    };

    const env: NodeJS.ProcessEnv = isolatedTestEnv(root, { ambient });

    const { stdout } = await runAsync(
      [
        process.execPath,
        "-e",
        `
import path from "node:path";
const env = process.env;
await Bun.write(env.DIRECTORATE_SETTINGS, "isolated settings");
await Bun.write(path.join(env.DIRECTORATE_STATE_DIR, "holder"), "configured lease");
await Bun.write(path.join(env.XDG_STATE_HOME, "opencode-directorate", "holder"), "default lease");
console.log(JSON.stringify(process.env));
`,
      ],
      { cwd: root, env }
    );

    const childEnv: NodeJS.ProcessEnv = Schema.decodeSync(
      Schema.fromJsonString(Schema.Record(Schema.String, Schema.String))
    )(stdout);

    for (const key of Object.keys(ambient)) {
      assert.equal(childEnv[key], env[key], key);
      assert.notEqual(
        childEnv[key],
        key === "PATH" ? undefined : ambient[key],
        key
      );
    }

    assert.equal(
      childEnv["GIT_CONFIG_GLOBAL"],
      process.platform === "win32" ? "NUL" : "/dev/null"
    );
    assert.equal(childEnv["GIT_CONFIG_NOSYSTEM"], "1");
    assert.equal(childEnv["GIT_TERMINAL_PROMPT"], "0");
    assert.equal(await readFile(settings, "utf-8"), "outer settings");
    assert.deepEqual(await readdir(outer), ["settings.json"]);
    assert.equal(
      await readFile(path.join(root, "state", "holder"), "utf-8"),
      "configured lease"
    );
    assert.equal(
      await readFile(
        path.join(root, "xdg-state", "opencode-directorate", "holder"),
        "utf-8"
      ),
      "default lease"
    );

    for (const key of [
      "DIRECTORATE_SETTINGS",
      "DIRECTORATE_STATE_DIR",
      "XDG_STATE_HOME",
      "TMPDIR",
      "HOME",
    ]) {
      for (const escape of [
        outer,
        `${root}/../${path.basename(outer)}`,
        "relative",
      ]) {
        assert.throws(
          () =>
            isolatedTestEnv(root, { ambient, overrides: { [key]: escape } }),
          /must be inside the test root/u
        );
      }
    }

    assert.throws(
      () =>
        isolatedTestEnv(root, {
          overrides: { DIRECTORATE_REAL_OPENCODE: "opencode" },
        }),
      /explicit absolute path/u
    );
    assert.throws(
      () => isolatedTestEnv(root, { overrides: { GIT_CONFIG_COUNT: "1" } }),
      /Cannot override GIT_CONFIG_COUNT/u
    );
    const host = path.join(outer, "opencode");
    const sameWorld = path.join(root, "shared-state");

    const shared: NodeJS.ProcessEnv = isolatedTestEnv(root, {
      overrides: {
        DIRECTORATE_REAL_OPENCODE: host,
        DIRECTORATE_STATE_DIR: sameWorld,
        XDG_STATE_HOME: sameWorld,
      },
    });

    assert.equal(shared["DIRECTORATE_STATE_DIR"], sameWorld);
    assert.equal(shared["XDG_STATE_HOME"], sameWorld);
    assert.equal(shared["DIRECTORATE_REAL_OPENCODE"], host);
  } finally {
    await rm(parent, { force: true, recursive: true });
  }
});
