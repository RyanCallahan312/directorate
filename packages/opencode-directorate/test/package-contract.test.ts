import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Effect, FileSystem, Schema } from "effect";

import { loadDesktopBundle } from "./gui-bundle.ts";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const run = promisify(execFile);

const readExports = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      exports: Schema.Struct({
        "./gui-experimental": Schema.String,
        "./tui": Schema.String,
      }),
    })
  )
);

const TUI_HOST_MODULES = new Set(["@opencode/plugin/rpc", "effect"]);

test("the packed GUI and TUI exports load with only the modules OpenCode provides", () =>
  Effect.runPromise(
    Effect.gen(function* packedGui() {
      const fs = yield* FileSystem.FileSystem;

      const directory = yield* fs.makeTempDirectoryScoped({
        prefix: "directorate-pack-",
      });

      const packed = Bun.spawnSync(
        [
          process.execPath,
          "pm",
          "pack",
          "--ignore-scripts",
          "--quiet",
          "--destination",
          directory,
        ],
        { cwd: packageRoot, timeout: 30_000 }
      );

      assert.equal(packed.exitCode, 0, packed.stderr.toString());
      assert.equal(packed.stderr.toString(), "");

      const archive = yield* fs.readFile(
        path.resolve(directory, packed.stdout.toString().trim())
      );

      const files = yield* Effect.promise(() =>
        new Bun.Archive(archive).files()
      );

      const manifest = files.get("package/package.json");

      assert.ok(manifest, "the tarball contains the package manifest");

      const { exports } = readExports(
        yield* Effect.promise(() => manifest.text())
      );

      const entry = exports["./gui-experimental"];

      assert.ok(
        entry.startsWith("./") && entry.endsWith(".cjs"),
        "the packed manifest exports the GUI as CommonJS"
      );

      const bundle = files.get(`package/${entry.slice(2)}`);
      assert.ok(bundle, `the tarball contains the GUI export target ${entry}`);

      const commands: string[] = [];

      const plugin = yield* Effect.promise(async () =>
        loadDesktopBundle<{
          add: (
            registry: { readonly id?: string },
            command: () => { slash?: { name: string } }
          ) => void;
        }>(await bundle.text())
      );

      plugin.setup({
        add: (_, command) => {
          const { slash } = command();

          if (slash) {
            commands.push(slash.name);
          }
        },
      });

      assert.ok(commands.includes("directorate-configure"));

      const tuiEntry = exports["./tui"];

      assert.ok(
        tuiEntry.startsWith("./dist/") && tuiEntry.endsWith(".js"),
        "the packed manifest exports the bundled TUI entrypoint"
      );

      const tuiBundle = files.get(`package/${tuiEntry.slice(2)}`);
      assert.ok(
        tuiBundle,
        `the tarball contains the TUI export target ${tuiEntry}`
      );

      const tuiSource = yield* Effect.promise(() => tuiBundle.text());

      const tuiImports = new Bun.Transpiler({
        loader: "js",
        target: "bun",
      })
        .scan(tuiSource)
        .imports.map((item) => item.path);

      for (const specifier of tuiImports) {
        assert.ok(
          TUI_HOST_MODULES.has(specifier),
          `the TUI bundle imports ${specifier}, which should be bundled instead of left external`
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer))
  ));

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

test("published entries provide their required runtime exports", async () => {
  await Promise.all(
    Object.entries(REQUIRED_EXPORTS).map(async ([specifier, name]) => {
      // Resolve through the package's exports map as a consumer would.
      const entry = await import(specifier);

      assert.ok(
        Object.hasOwn(entry, name),
        `[E1] ${specifier} must export ${name}`
      );
    })
  );
});

test("each package entry loads in a fresh node process", async () => {
  const entries = [
    "src/index.ts",
    "src/rpc.ts",
    "src/tui.ts",
    "src/gui.ts",
    "dist/tui.js",
  ];

  const results = await Promise.all(entries.map(loadAlone));
  const failures = results.flat();

  assert.deepEqual(failures, [], failures.join("\n\n"));
});
