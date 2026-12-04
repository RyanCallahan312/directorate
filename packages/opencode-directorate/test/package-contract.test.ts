import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const builtGui = path.join(packageRoot, "dist", "gui-experimental.cjs");
const run = promisify(execFile);

test.skipIf(!existsSync(builtGui))(
  "the built GUI bundle requires only effect and @opencode/plugin/{gui,rpc}",
  () => {
    const allowed = ["effect", "@opencode/plugin/gui", "@opencode/plugin/rpc"];

    const required = [
      ...new Set(
        [
          ...readFileSync(builtGui, "utf-8").matchAll(
            /\brequire\(\s*["'](?<specifier>[^"']+)["']\s*\)/gu
          ),
        ].map(({ groups }) => groups?.specifier ?? "")
      ),
    ].toSorted();

    assert.deepEqual(
      required.filter(
        (specifier) =>
          !allowed.some(
            (pkg) => specifier === pkg || specifier.startsWith(`${pkg}/`)
          )
      ),
      [],
      `dist/gui-experimental.cjs requires: ${required.join(", ")}`
    );
  }
);

const loadAlone = async (modulePath: string) => {
  const url = pathToFileURL(path.join(packageRoot, modulePath)).href;

  try {
    const { stderr, stdout } = await run(
      "node",
      [
        "--input-type=module",
        "--eval",
        `await import(${JSON.stringify(url)});`,
      ],
      { cwd: packageRoot, timeout: 60_000 }
    );

    return (
      [
        ["stdout", stdout],
        ["stderr", stderr],
      ] as const
    ).flatMap(([stream, output]) =>
      output === "" ? [] : [`${modulePath} wrote to ${stream}:\n${output}`]
    );
  } catch (error) {
    return [`${modulePath} failed to load on its own:\n${String(error)}`];
  }
};

test("the isolated import reports output from a successful child", async () => {
  const fixture = "test/package-fixtures/noisy.mjs";
  const diagnostics = await loadAlone(fixture);

  assert.equal(diagnostics.length, 2);
  assert.equal(diagnostics[0], `${fixture} wrote to stdout:\nimport stdout\n`);
  assert.ok(diagnostics[1]?.startsWith(`${fixture} wrote to stderr:\n`));
  assert.match(diagnostics.join("\n"), /Warning: import warning/u);
});

test("the isolated import retains stderr when the child fails", async () => {
  const missing = "test/package-fixtures/missing.mjs";
  const failures = await loadAlone(missing);

  assert.equal(failures.length, 1);
  assert.ok(failures[0]?.startsWith(`${missing} failed to load on its own:\n`));
  assert.match(failures.join("\n"), /Error \[ERR_MODULE_NOT_FOUND\]/u);
});

const REQUIRED_EXPORTS = {
  "@rc312/opencode-directorate": "default",
  "@rc312/opencode-directorate/rpc": "DirectorateRpc",
  "@rc312/opencode-directorate/tui": "default",
};

test("published source entries provide their required runtime exports", async () => {
  await Promise.all(
    Object.entries(REQUIRED_EXPORTS).map(async ([specifier, name]) => {
      // Resolve through the package's exports map as a consumer would.
      const entry = await import(specifier);

      assert.ok(Object.hasOwn(entry, name), `${specifier} must export ${name}`);
    })
  );
});

test("each package entry loads in a fresh node process", async () => {
  const entries = ["src/index.ts", "src/rpc.ts", "src/tui.ts", "src/gui.ts"];
  const results = await Promise.all(entries.map(loadAlone));
  const failures = results.flat();

  assert.deepEqual(failures, [], failures.join("\n\n"));
});
