import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { Effect, FileSystem, Path, Predicate, Schema, Stream } from "effect";
import { ChildProcess } from "effect/process";
import { Visitor, parseSync, build as viteBuild } from "vite";
import type { ESTree } from "vite";

import packageManifest from "../package.json" with { type: "json" };
import {
  clientBundleGuard,
  findForbiddenInlinedModules,
  GUI_ALLOWED_EXTERNALS,
  TUI_ALLOWED_EXTERNALS,
  validateClientBundleChunk,
} from "../vite.config.ts";
import { platform } from "./ci/run.ts";
import { loadDesktopBundle } from "./gui-bundle.ts";
import { readArchiveTextFiles } from "./package-artifact.ts";
import { runAsync } from "./process.ts";
import { makeScratchDir } from "./scratch.ts";

const packageRoot = path.resolve(import.meta.dirname, "..");
const repoRoot = path.resolve(packageRoot, "../..");

const DependencyMapSchema = Schema.Record(Schema.String, Schema.String);

const ExportTargetSchema = Schema.Union([
  Schema.String,
  Schema.Record(Schema.String, Schema.String),
]);

const PackedManifestSchema = Schema.fromJsonString(
  Schema.Struct({
    dependencies: Schema.optionalKey(DependencyMapSchema),
    devDependencies: Schema.optionalKey(DependencyMapSchema),
    exports: Schema.Record(Schema.String, ExportTargetSchema),
    optionalDependencies: Schema.optionalKey(DependencyMapSchema),
    peerDependencies: Schema.optionalKey(DependencyMapSchema),
  })
);

const decodeManifest = Schema.decodeUnknownSync(PackedManifestSchema);

const EXPECTED_DIST_MEMBERS = [
  "package/dist/gui/plugin.toml",
  "package/dist/gui/init.js",
  "package/dist/tui.js",
] as const;

const GUI_EXPECTED_EXTERNALS = ["@opencode/plugin"] as const;
const TUI_EXPECTED_EXTERNALS = ["@opencode/plugin/rpc", "effect"] as const;

const scanEmittedSpecifiers = (source: string) =>
  new Bun.Transpiler({
    loader: "js",
    target: "bun",
  }).scanImports(source);

const finiteTargets = (
  expression: ESTree.Expression | ESTree.SpreadElement | undefined
): readonly string[] | undefined => {
  if (expression?.type === "Literal" && Predicate.isString(expression.value)) {
    return [expression.value];
  }

  if (
    expression?.type === "TemplateLiteral" &&
    expression.expressions.length === 0
  ) {
    const value = expression.quasis[0]?.value.cooked;

    return Predicate.isString(value) ? [value] : undefined;
  }

  if (expression?.type === "ConditionalExpression") {
    const left = finiteTargets(expression.consequent);
    const right = finiteTargets(expression.alternate);

    return left && right ? [...left, ...right] : undefined;
  }

  return undefined;
};

const visitNativeLoaders = (
  fileName: string,
  source: string,
  visit: (
    kind: "dynamic-import" | "require-call",
    targets: readonly string[] | undefined
  ) => void
) => {
  let nativeRequire = "__directorateNativeRequire";

  while (source.includes(nativeRequire)) {
    nativeRequire += "_";
  }

  // Bun's define rewrites only the unbound require. Vite's inlined modules
  // can call local wrappers; their arguments are not external specifiers.
  const markedSource = new Bun.Transpiler({
    define: { require: nativeRequire },
    loader: "js",
    target: "bun",
  }).transformSync(source);

  const parsed = parseSync(fileName, markedSource);

  assert.deepEqual(parsed.errors, []);

  new Visitor({
    CallExpression(node) {
      if (
        node.callee.type === "Identifier" &&
        node.callee.name === nativeRequire
      ) {
        visit("require-call", finiteTargets(node.arguments[0]));
      }
    },
    ImportExpression(node) {
      visit("dynamic-import", finiteTargets(node.source));
    },
  }).visit(parsed.program);
};

const validateEmittedBundle = (
  fileName: string,
  source: string,
  allowedExternals: ReadonlySet<string>,
  requiredExternals: readonly string[] = []
): readonly string[] => {
  const scanned = scanEmittedSpecifiers(source);
  const seen = new Set<string>();
  const issues: string[] = [];

  const checkExternal = (specifier: string, kind: string) => {
    if (specifier.startsWith("#")) {
      issues.push(
        `${fileName} contains unresolved package-private import "${specifier}" (${kind})`
      );
    } else if (!allowedExternals.has(specifier)) {
      issues.push(
        `${fileName} has unapproved ${kind} external "${specifier}" (allowed: ${[...allowedExternals].toSorted().join(", ")})`
      );
    }
  };

  for (const item of scanned) {
    seen.add(item.path);
    checkExternal(item.path, item.kind);
  }

  visitNativeLoaders(fileName, source, (kind, targets) => {
    if (!targets) {
      issues.push(
        `${fileName} has unresolved computed ${kind}; use a literal or choose among explicit allowed host modules`
      );

      return;
    }

    for (const target of targets) {
      if (!scanned.some((item) => item.kind === kind && item.path === target)) {
        checkExternal(target, kind);
      }
    }
  });

  for (const expected of requiredExternals) {
    if (!seen.has(expected)) {
      issues.push(
        `${fileName} did not report expected external "${expected}" (scanner blind spot or missing host binding)`
      );
    }
  }

  return issues;
};

const listRelativeFiles = (
  rootDir: string,
  subdir: string
): readonly string[] =>
  readdirSync(path.join(rootDir, subdir), {
    recursive: true,
    withFileTypes: true,
  })
    .flatMap((entry) =>
      entry.isFile()
        ? [
            path
              .relative(rootDir, path.join(entry.parentPath, entry.name))
              .replaceAll(path.sep, "/"),
          ]
        : []
    )
    .toSorted();

const requiredBundledAssets = (): readonly string[] => [
  ...listRelativeFiles(packageRoot, "agents"),
  ...listRelativeFiles(packageRoot, "skills"),
];

const exportTargetsOf = (
  exportsField: Record<string, string | Record<string, string>>
): readonly string[] =>
  Object.values(exportsField).flatMap((entry) =>
    Predicate.isString(entry) ? [entry] : Object.values(entry)
  );

const validateManifestExports = (
  manifest: typeof PackedManifestSchema.Type,
  archiveFiles: ReadonlyMap<string, string>
): readonly string[] => {
  const issues: string[] = [];

  for (const target of exportTargetsOf(manifest.exports)) {
    if (!target.startsWith("./")) {
      issues.push(`export target "${target}" must be package-relative`);
      continue;
    }

    const member = `package/${target.slice(2)}`;

    if (!archiveFiles.has(member)) {
      issues.push(
        `export target "${target}" is missing from archive (${member})`
      );
    }
  }

  return issues;
};

const validateManifestCatalogRanges = (
  manifest: typeof PackedManifestSchema.Type
): readonly string[] => {
  const issues: string[] = [];

  for (const [section, deps] of [
    ["dependencies", manifest.dependencies],
    ["devDependencies", manifest.devDependencies],
    ["peerDependencies", manifest.peerDependencies],
    ["optionalDependencies", manifest.optionalDependencies],
  ] as const) {
    if (deps === undefined) {
      continue;
    }

    for (const [name, range] of Object.entries(deps)) {
      if (range.startsWith("catalog:")) {
        issues.push(
          `packed package.json retains unresolved ${section}.${name} range "${range}"`
        );
      }
    }
  }

  return issues;
};

const validateArchiveClientBundles = (
  manifest: typeof PackedManifestSchema.Type,
  archiveFiles: ReadonlyMap<string, string>
): readonly string[] => {
  const issues: string[] = [];

  const distMembers = [...archiveFiles.keys()]
    .filter((key) => key.startsWith("package/dist/"))
    .toSorted();

  for (const member of distMembers) {
    if (!EXPECTED_DIST_MEMBERS.some((expected) => expected === member)) {
      issues.push(`unexpected extra dist output "${member}" in archive`);
    }
  }

  const guiEntry = manifest.exports["./gui-experimental"];

  if (
    guiEntry !== "./dist/gui/plugin.toml" ||
    !archiveFiles.has("package/dist/gui/plugin.toml")
  ) {
    issues.push("Desktop requires the packed gui/plugin.toml manifest");
  } else {
    const guiSource = archiveFiles.get("package/dist/gui/init.js");

    if (guiSource !== undefined) {
      issues.push(
        ...validateEmittedBundle(
          "./dist/gui/init.js",
          guiSource,
          GUI_ALLOWED_EXTERNALS,
          GUI_EXPECTED_EXTERNALS
        )
      );
    }
  }

  const tuiEntry = manifest.exports["./tui"];

  if (
    !Predicate.isString(tuiEntry) ||
    !tuiEntry.startsWith("./dist/") ||
    !tuiEntry.endsWith(".js")
  ) {
    issues.push("the packed manifest must export ./tui from ./dist/*.js");
  } else {
    const tuiSource = archiveFiles.get(`package/${tuiEntry.slice(2)}`);

    if (tuiSource !== undefined) {
      issues.push(
        ...validateEmittedBundle(
          tuiEntry,
          tuiSource,
          TUI_ALLOWED_EXTERNALS,
          TUI_EXPECTED_EXTERNALS
        )
      );
    }
  }

  return issues;
};

const validatePackedArchive = (
  archiveFiles: ReadonlyMap<string, string>,
  requiredAssets: readonly string[]
): readonly string[] => {
  const manifestText = archiveFiles.get("package/package.json");

  if (manifestText === undefined) {
    return ["the tarball is missing package/package.json"];
  }

  const manifest = decodeManifest(manifestText);

  const issues: string[] = [
    ...validateManifestExports(manifest, archiveFiles),
    ...validateManifestCatalogRanges(manifest),
    ...validateArchiveClientBundles(manifest, archiveFiles),
  ];

  for (const asset of requiredAssets) {
    if (!archiveFiles.has(`package/${asset}`)) {
      issues.push(`required bundled asset "${asset}" is missing from archive`);
    }
  }

  if (archiveFiles.has("package/src/AGENTS.md")) {
    issues.push(
      "package/src/AGENTS.md must be excluded from the published archive"
    );
  }

  return issues;
};

const assertDesktopBundleLoads = async (guiSource: string) => {
  const commands: string[] = [];

  const plugin = await loadDesktopBundle(guiSource);

  plugin.setup({
    Disposing: { Connect: () => {} },
    AddCommand: ({ slash }) => {
      if (slash) {
        commands.push(slash.name);
      }
    },
  });

  assert.ok(commands.includes("directorate-configure"));
};

const reviewDescription =
  "Start a Directorate review [request, --plan, --profile name, --scope branch|local|repository|staged|unstaged|committed|name, --path, --exclude, --include-untracked, --since-last-review, or --recheck <seal>]";

const changedDescription = "Reloaded Directorate review from packed source";

const editPackedReviewCommand = (packed: string) => {
  const command = path.join(packed, "src/review/command.ts");
  const source = readFileSync(command, "utf-8");
  assert.equal(source.split(reviewDescription).length, 2);
  writeFileSync(command, source.replace(reviewDescription, changedDescription));
};

const serverDependencies = [
  ["@effect/platform-node", "@effect/platform-node/NodeFileSystem", "../.."],
  ["@opencode/schema", "@opencode/schema/package.json", ".."],
  ["@xstate/effect", "@xstate/effect", "../.."],
  ["jsonc-parser", "jsonc-parser/package.json", ".."],
  ["xstate", "xstate/package.json", ".."],
] as const;

const linkInstalledDependencies = (
  modules: string,
  dependencies: readonly (readonly [string, string, string])[]
) => {
  // Use the frozen workspace install, including its transitive dependency tree.
  // The packed plugin source itself is never a symlink to the workspace.
  for (const [name, manifestOrEntry, up] of dependencies) {
    const installed = path.resolve(
      Bun.resolveSync(manifestOrEntry, packageRoot),
      up
    );

    const destination = path.join(modules, name);
    mkdirSync(path.dirname(destination), { recursive: true });
    symlinkSync(
      installed,
      destination,
      process.platform === "win32" ? "junction" : "dir"
    );
  }
};

const assertPackedServerReloads = async (
  archive: Uint8Array,
  parent: string
) => {
  const consumer = path.join(parent, "server-consumer");
  const modules = path.join(consumer, "node_modules");
  const packed = path.join(modules, "@rc312/opencode-directorate");
  await new Bun.Archive(archive).extract(consumer);
  mkdirSync(path.dirname(packed), { recursive: true });
  renameSync(path.join(consumer, "package"), packed);
  linkInstalledDependencies(modules, [
    ...serverDependencies,
    ["@opencode/plugin", "@opencode/plugin/package.json", ".."],
    ["effect", "effect/package.json", ".."],
  ]);

  const worker = path.join(consumer, "server-activation.mjs");
  cpSync(
    new URL("package-fixtures/server-activation.mjs", import.meta.url),
    worker
  );

  const activate = async (expected: string) => {
    const { stderr, stdout } = await runAsync(
      [process.execPath, "--no-install", worker],
      {
        cwd: consumer,
        env: {
          DIRECTORATE_STATE_DIR: path.join(consumer, "state"),
          HOME: consumer,
          PATH: process.env["PATH"],
          XDG_CONFIG_HOME: path.join(consumer, ".config"),
          XDG_STATE_HOME: path.join(consumer, ".local/state"),
        },
        timeout: 5000,
      }
    );

    assert.equal(stderr, "");

    const { pid, activation, description } =
      /^(?<pid>\d+) (?<activation>[a-f0-9-]+) (?<description>.+)\n$/u.exec(
        stdout
      )?.groups ?? {};

    assert.ok(
      pid !== undefined &&
        pid !== "" &&
        activation !== undefined &&
        activation !== "",
      stdout
    );
    assert.equal(description, expected);

    return { activation, pid };
  };

  const before = await activate(reviewDescription);
  editPackedReviewCommand(packed);
  const after = await activate(changedDescription);
  assert.notEqual(after.pid, before.pid);
  assert.notEqual(after.activation, before.activation);
};

const assertPackedTuiLoads = async (archive: Uint8Array, parent: string) => {
  const consumer = path.join(parent, "consumer");
  const modules = path.join(consumer, "node_modules");
  const packed = path.join(modules, "@rc312/opencode-directorate");
  await new Bun.Archive(archive).extract(consumer);
  mkdirSync(path.dirname(packed), { recursive: true });
  renameSync(path.join(consumer, "package"), packed);

  // Copy only the packages that implement the runtime's provided modules.
  // Following workspace symlinks in the worker could resolve other repo dependencies.
  for (const name of ["effect", "@opencode/plugin", "@opencode/schema"]) {
    const source = path.dirname(
      Bun.resolveSync(`${name}/package.json`, packageRoot)
    );

    cpSync(source, path.join(modules, name), { recursive: true });
  }

  const worker = "tui-resolver.mjs";
  cpSync(
    new URL("package-fixtures/tui-resolver.mjs", import.meta.url),
    path.join(consumer, worker)
  );

  const launch = (entry: string, mode: string) =>
    Bun.spawnSync([process.execPath, "--no-install", worker, entry, mode], {
      cwd: consumer,
      env: { HOME: consumer, PATH: process.env["PATH"] },
      killSignal: "SIGKILL",
      timeout: 5000,
    });

  const positive = launch("@rc312/opencode-directorate/tui", "hook");
  assert.equal(positive.signalCode, undefined, positive.stdout.toString());
  assert.equal(positive.exitCode, 0, positive.stderr.toString());
  assert.equal(positive.stderr.toString(), "");
  assert.equal(
    positive.stdout.toString(),
    "plugin setup completed\n/directorate-configure registered\nsettings interaction saved\n"
  );

  // Keep this fixture inside the approved root so the only difference is
  // the raw package-private alias; plain Bun must resolve that alias.
  const fixture = path.join(packed, "unbundled");
  mkdirSync(fixture);
  writeFileSync(
    path.join(fixture, "package.json"),
    JSON.stringify({
      imports: { "#fixture/settings.mjs": "./settings.mjs" },
      type: "module",
    })
  );
  writeFileSync(
    path.join(fixture, "settings.mjs"),
    'export default { id: "unbundled-fixture" };'
  );
  cpSync(
    new URL("package-fixtures/unbundled-tui.mjs", import.meta.url),
    path.join(fixture, "tui.mjs")
  );
  const entry = "./node_modules/@rc312/opencode-directorate/unbundled/tui.mjs";
  const plain = launch(entry, "plain");
  assert.equal(plain.exitCode, 0, plain.stderr.toString());
  assert.equal(plain.stderr.toString(), "");
  assert.equal(plain.stdout.toString(), "plain alias resolved\n");

  const rejected = launch(entry, "hook");
  assert.equal(rejected.signalCode, undefined, rejected.stdout.toString());
  assert.equal(rejected.exitCode, 1, rejected.stderr.toString());
  assert.equal(rejected.stdout.toString(), "");
  assert.match(
    rejected.stderr.toString(),
    /TUI_RESOLVER_RAW_IMPORT #fixture\/settings\.mjs/u
  );
};

const stageCleanWorkspace = (stagingRoot: string) => {
  const stagedPackage = path.join(stagingRoot, "packages/opencode-directorate");

  mkdirSync(stagedPackage, { recursive: true });
  cpSync(
    path.join(repoRoot, "package.json"),
    path.join(stagingRoot, "package.json")
  );
  symlinkSync(
    path.join(repoRoot, "node_modules"),
    path.join(stagingRoot, "node_modules"),
    process.platform === "win32" ? "junction" : "dir"
  );

  const packageEntries = [
    "CHANGELOG.md",
    "README.md",
    "agents",
    "gui",
    "directorate.example.json",
    "package.json",
    "skills",
    "src",
    "vite.config.ts",
  ];

  for (const entry of packageEntries) {
    const source = path.join(packageRoot, entry);

    if (existsSync(source)) {
      cpSync(source, path.join(stagedPackage, entry), { recursive: true });
    }
  }

  symlinkSync(
    path.join(packageRoot, "node_modules"),
    path.join(stagedPackage, "node_modules"),
    process.platform === "win32" ? "junction" : "dir"
  );

  return stagedPackage;
};

const pack = Effect.fnUntraced(function* pack(
  cwd: string,
  args: readonly string[]
) {
  const child = yield* ChildProcess.make(
    process.execPath,
    ["pm", "pack", ...args],
    {
      cwd,
      stderr: "pipe",
      stdin: "ignore",
      stdout: "pipe",
    }
  );

  const [code, stdout, stderr] = yield* Effect.all(
    [
      child.exitCode,
      child.stdout.pipe(Stream.decodeText(), Stream.mkString),
      child.stderr.pipe(Stream.decodeText(), Stream.mkString),
    ],
    { concurrency: "unbounded" }
  );

  assert.equal(code, 0, stderr);

  return { stderr, stdout };
}, Effect.scoped);

class PackageCheckFailed extends Schema.TaggedError<
  PackageCheckFailed,
  { readonly brand: unique symbol }
>()("PackageCheckFailed", { cause: Schema.Defect() }) {}

const packageCheck = <A>(run: () => PromiseLike<A>) =>
  Effect.tryPromise({
    catch: (cause) => new PackageCheckFailed({ cause }),
    try: run,
  });

test("the packed GUI and TUI exports load with only the modules OpenCode provides", async () => {
  await Effect.runPromise(
    Effect.gen(function* packedGui() {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;

      const directory = yield* makeScratchDir("directorate-pack-");

      const { stderr, stdout } = yield* pack(packageRoot, [
        "--ignore-scripts",
        "--quiet",
        "--destination",
        directory,
      ]).pipe(Effect.timeout("30 seconds"));

      assert.equal(stderr, "");

      const archive = yield* fs.readFile(
        paths.resolve(directory, stdout.trim())
      );

      const files = yield* packageCheck(
        async () => await readArchiveTextFiles(archive)
      );

      const assets = requiredBundledAssets();
      const issues = validatePackedArchive(files, assets);

      assert.deepEqual(issues, [], issues.join("\n"));

      const manifest = files.get("package/dist/gui/plugin.toml");
      assert.ok(manifest !== undefined && manifest !== "");
      assert.deepEqual(Bun.TOML.parse(manifest), {
        capabilities: ["server-write"],
        contract: "1.23",
        id: "directorate",
        name: "The Directorate",
        version: packageManifest.version,
      });

      const guiSource = files.get("package/dist/gui/init.js");
      assert.ok(
        guiSource !== undefined && guiSource !== "",
        "the tarball contains package/dist/gui/init.js"
      );

      yield* packageCheck(async () => {
        await assertDesktopBundleLoads(guiSource);
      });
    }).pipe(Effect.scoped, Effect.provide(platform))
  );
});

test("a clean-staging pack builds both bundles via prepack and ships complete, resolved artifacts", async () => {
  await Effect.runPromise(
    Effect.gen(function* cleanStagingPack() {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;

      const stagingRoot = yield* makeScratchDir("directorate-clean-pack-");

      const outDir = paths.join(stagingRoot, "tarballs");
      yield* fs.makeDirectory(outDir);

      const stagedPackage = stageCleanWorkspace(stagingRoot);
      assert.equal(
        yield* fs.exists(paths.join(stagedPackage, "dist")),
        false,
        "clean staging must start without prebuilt dist/"
      );

      const { stderr: stderrText } = yield* pack(stagedPackage, [
        "--destination",
        outDir,
      ]).pipe(Effect.timeout("60 seconds"));

      assert.match(stderrText, /vite build && vite build --mode tui/u);

      const unexpectedStderr = stderrText
        .split("\n")
        .filter((line) => line !== "" && !line.startsWith("$ "));

      assert.deepEqual(unexpectedStderr, [], stderrText);

      const tarballs = (yield* fs.readDirectory(outDir)).filter((name) =>
        name.endsWith(".tgz")
      );

      assert.equal(
        tarballs.length,
        1,
        `expected one tarball, found: ${tarballs.join(", ")}`
      );
      const [tarball] = tarballs;
      assert.ok(tarball !== undefined && tarball !== "");

      const archive = yield* fs.readFile(paths.join(outDir, tarball));

      const files = yield* packageCheck(
        async () => await readArchiveTextFiles(archive)
      );

      const assets = requiredBundledAssets();
      const issues = validatePackedArchive(files, assets);

      assert.deepEqual(issues, [], issues.join("\n"));

      const guiSource = files.get("package/dist/gui/init.js");
      assert.ok(
        guiSource !== undefined && guiSource !== "",
        "prepack produced package/dist/gui/init.js"
      );

      yield* packageCheck(async () => {
        await assertDesktopBundleLoads(guiSource);
      });
      yield* packageCheck(async () => {
        await assertPackedTuiLoads(archive, stagingRoot);
      });
      yield* packageCheck(async () => {
        await assertPackedServerReloads(archive, stagingRoot);
      });
    }).pipe(Effect.scoped, Effect.provide(platform))
  );
});

test("bundle inspection rejects leaked # specifiers, unapproved CJS/ESM/dynamic externals, and extra chunks", () => {
  const cleanGui = 'let e=require("@opencode/plugin");exports.default={};';

  assert.deepEqual(
    validateEmittedBundle(
      "./dist/gui/init.js",
      cleanGui,
      GUI_ALLOWED_EXTERNALS,
      GUI_EXPECTED_EXTERNALS
    ),
    []
  );

  const cjsLeakedHash = validateEmittedBundle(
    "./dist/gui/init.js",
    `${cleanGui}const s=require("#settings/rpc.ts");`,
    GUI_ALLOWED_EXTERNALS
  );

  assert.match(
    cjsLeakedHash.join("\n"),
    /unresolved package-private import "#settings\/rpc\.ts"/u
  );

  const esmLeakedHash = validateEmittedBundle(
    "./dist/tui.js",
    'import { Rpc } from "@opencode/plugin/rpc";\nexport { x } from "#settings/file.ts";',
    TUI_ALLOWED_EXTERNALS
  );

  assert.match(
    esmLeakedHash.join("\n"),
    /unresolved package-private import "#settings\/file\.ts"/u
  );

  const dynamicLeakedHash = validateEmittedBundle(
    "./dist/tui.js",
    'const load = () => import("#review/window.ts");',
    TUI_ALLOWED_EXTERNALS
  );

  assert.match(
    dynamicLeakedHash.join("\n"),
    /unresolved package-private import "#review\/window\.ts"/u
  );

  const cjsUnapproved = validateEmittedBundle(
    "./dist/gui/init.js",
    `${cleanGui}const fs=require("node:fs");`,
    GUI_ALLOWED_EXTERNALS
  );

  assert.match(
    cjsUnapproved.join("\n"),
    /unapproved require-call external "node:fs"/u
  );

  const esmUnapproved = validateEmittedBundle(
    "./dist/tui.js",
    'import { Plugin } from "@opencode/plugin/gui";\nimport { Effect } from "effect";',
    TUI_ALLOWED_EXTERNALS
  );

  assert.match(
    esmUnapproved.join("\n"),
    /unapproved import-statement external "@opencode\/plugin\/gui"/u
  );

  const dynamicUnapproved = validateEmittedBundle(
    "./dist/gui/init.js",
    `${cleanGui}const m=import("xstate");`,
    GUI_ALLOWED_EXTERNALS
  );

  assert.match(
    dynamicUnapproved.join("\n"),
    /unapproved dynamic-import external "xstate"/u
  );

  const missingRequiredExternal = validateEmittedBundle(
    "./dist/gui/init.js",
    "exports.default = {};",
    GUI_ALLOWED_EXTERNALS,
    GUI_EXPECTED_EXTERNALS
  );

  assert.match(
    missingRequiredExternal.join("\n"),
    /did not report expected external "@opencode\/plugin"/u
  );
});

test("bundle inspection rejects unresolved native loaders and checks all explicit alternatives", () => {
  const gui = "./dist/gui/init.js";
  const tui = "./dist/tui.js";
  const computedRequire = 'exports.load = (name) => require("node:" + name);';
  const computedImport = "export const load = (name) => import(name);";

  assert.deepEqual(scanEmittedSpecifiers(computedRequire), []);
  assert.deepEqual(scanEmittedSpecifiers(computedImport), []);
  assert.deepEqual(
    validateEmittedBundle(gui, computedRequire, GUI_ALLOWED_EXTERNALS),
    [
      `${gui} has unresolved computed require-call; use a literal or choose among explicit allowed host modules`,
    ]
  );
  assert.deepEqual(
    validateEmittedBundle(tui, computedImport, TUI_ALLOWED_EXTERNALS),
    [
      `${tui} has unresolved computed dynamic-import; use a literal or choose among explicit allowed host modules`,
    ]
  );

  assert.deepEqual(
    validateEmittedBundle(
      tui,
      'exports.load = (rpc) => require(rpc ? "@opencode/plugin/rpc" : `effect`);',
      TUI_ALLOWED_EXTERNALS
    ),
    []
  );
  assert.deepEqual(
    validateEmittedBundle(
      tui,
      'export const load = (rpc) => import(rpc ? "@opencode/plugin/rpc" : "effect");',
      TUI_ALLOWED_EXTERNALS
    ),
    []
  );
  assert.match(
    validateEmittedBundle(
      tui,
      'export const load = (rpc) => import(rpc ? "@opencode/plugin/rpc" : "node:fs");',
      TUI_ALLOWED_EXTERNALS
    ).join("\n"),
    /unapproved dynamic-import external "node:fs"/u
  );
  assert.deepEqual(
    validateEmittedBundle(
      gui,
      "exports.load = (require, name) => require(name);",
      GUI_ALLOWED_EXTERNALS
    ),
    []
  );
});

test("Vite-inlined dynamic imports pass the emitted bundle scan", async () => {
  await Effect.runPromise(
    Effect.gen(function* viteInlineWitness() {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;
      const scratch = yield* makeScratchDir("directorate-vite-inline-");
      const entry = paths.join(scratch, "entry.ts");
      const local = paths.join(scratch, "local.ts");

      yield* fs.writeFileString(
        entry,
        'export const load = () => import("./local.ts");'
      );
      yield* fs.writeFileString(
        local,
        'export const message = "directorate-vite-inline-value";'
      );

      const output = yield* packageCheck(
        async () =>
          await viteBuild({
            build: {
              lib: { entry, fileName: () => "tui.js", formats: ["es"] },
              rolldownOptions: { output: { codeSplitting: false } },
              write: false,
            },
            configFile: false,
            logLevel: "silent",
          })
      );

      assert.ok(Array.isArray(output));
      const [bundle] = output;
      const [chunk] = bundle?.output ?? [];
      assert.ok(chunk?.type === "chunk");
      assert.match(chunk.code, /directorate-vite-inline-value/u);
      assert.deepEqual(
        validateEmittedBundle(
          chunk.fileName,
          chunk.code,
          TUI_ALLOWED_EXTERNALS
        ),
        []
      );
    }).pipe(Effect.scoped, Effect.provide(platform))
  );
});

test("build-time client bundle guard rejects inlined server modules and unexpected extra chunks", () => {
  const allowedIds = [
    path.join(packageRoot, "src/gui.ts"),
    path.join(packageRoot, "src/settings/rpc.ts"),
    path.join(packageRoot, "src/review/window.ts"),
  ];

  assert.deepEqual(findForbiddenInlinedModules(allowedIds, packageRoot), []);
  assert.deepEqual(
    validateClientBundleChunk(
      "gui/init.js",
      "gui/init.js",
      ["@opencode/plugin"],
      allowedIds,
      GUI_ALLOWED_EXTERNALS,
      packageRoot
    ),
    []
  );

  const forbiddenInlined = findForbiddenInlinedModules(
    [
      path.join(
        packageRoot,
        "node_modules/@effect/platform-node/dist/NodeFileSystem.js"
      ),
      path.join(
        packageRoot,
        "node_modules/@opencode/plugin/dist/effect/index.js"
      ),
      path.join(packageRoot, "node_modules/xstate/dist/xstate.esm.js"),
      path.join(packageRoot, "src/index.ts"),
      path.join(packageRoot, "src/review/review.ts"),
      path.join(packageRoot, "src/records/journal.ts"),
      path.join(packageRoot, "src/platform/mailroom/keyed-actor-family.ts"),
      path.join(packageRoot, "src/settings/store.ts"),
    ],
    packageRoot
  );

  assert.equal(forbiddenInlined.length, 8, forbiddenInlined.join("\n"));
  assert.match(forbiddenInlined.join("\n"), /@effect\/platform-node/u);
  assert.match(forbiddenInlined.join("\n"), /@opencode\/plugin/u);
  assert.match(forbiddenInlined.join("\n"), /xstate/u);
  assert.match(forbiddenInlined.join("\n"), /src\/index\.ts/u);
  assert.match(forbiddenInlined.join("\n"), /src\/review\/review\.ts/u);
  assert.match(forbiddenInlined.join("\n"), /src\/records\/journal\.ts/u);
  assert.match(
    forbiddenInlined.join("\n"),
    /src\/platform\/mailroom\/keyed-actor-family\.ts/u
  );
  assert.match(forbiddenInlined.join("\n"), /src\/settings\/store\.ts/u);

  const extraChunkIssues = validateClientBundleChunk(
    "chunk-extra.js",
    "tui.js",
    ["effect"],
    allowedIds,
    TUI_ALLOWED_EXTERNALS,
    packageRoot
  );

  assert.match(
    extraChunkIssues.join("\n"),
    /unexpected output chunk "chunk-extra\.js"/u
  );
});

test("Vite build hook fails when a client bundle inlines a server module or imports an unapproved external", async () => {
  await Effect.runPromise(
    Effect.gen(function* viteInlinedWitness() {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;

      const scratch = yield* makeScratchDir("directorate-vite-guard-");

      const inlinedEntry = paths.join(scratch, "inlined-server.ts");
      const xstateEntry = Bun.resolveSync("xstate", packageRoot);

      yield* fs.writeFileString(
        inlinedEntry,
        `export { createMachine } from ${JSON.stringify(xstateEntry)};\n`
      );

      yield* packageCheck(async () => {
        await assert.rejects(
          async () =>
            await viteBuild({
              build: {
                lib: {
                  entry: inlinedEntry,
                  fileName: () => "tui.js",
                  formats: ["es"],
                },
                write: false,
              },
              configFile: false,
              logLevel: "silent",
              plugins: [clientBundleGuard("tui.js", TUI_ALLOWED_EXTERNALS)],
              root: packageRoot,
            }),
          /inlined forbidden server package "xstate"/u
        );
      });

      const externalEntry = paths.join(scratch, "unapproved-external.ts");

      yield* fs.writeFileString(
        externalEntry,
        'export { readFileSync } from "node:fs";\n'
      );

      yield* packageCheck(async () => {
        await assert.rejects(
          async () =>
            await viteBuild({
              build: {
                lib: {
                  entry: externalEntry,
                  fileName: () => "tui.js",
                  formats: ["es"],
                },
                rolldownOptions: { external: ["node:fs"] },
                write: false,
              },
              configFile: false,
              logLevel: "silent",
              plugins: [clientBundleGuard("tui.js", TUI_ALLOWED_EXTERNALS)],
              root: packageRoot,
            }),
          /imports unapproved external "node:fs"/u
        );
      });
    }).pipe(Effect.scoped, Effect.provide(platform))
  );
});

test("archive contract check rejects missing exports, missing assets, unresolved catalog ranges, and extra chunks", () => {
  const validManifest = JSON.stringify({
    dependencies: { xstate: "6.0.0-beta.5" },
    exports: {
      ".": "./src/index.ts",
      "./gui-experimental": "./dist/gui/plugin.toml",
      "./rpc": "./src/rpc.ts",
      "./tui": "./dist/tui.js",
    },
    peerDependencies: { "@opencode/plugin": "2.4.4", effect: "4.1.0" },
  });

  const baseFiles = () =>
    new Map<string, string>([
      ["package/package.json", validManifest],
      ["package/src/index.ts", "export default {};"],
      ["package/src/rpc.ts", "export const DirectorateRpc = {};"],
      ["package/dist/gui/plugin.toml", 'id = "directorate"'],
      ["package/dist/gui/init.js", 'require("@opencode/plugin");'],
      [
        "package/dist/tui.js",
        'import "effect";\nimport "@opencode/plugin/rpc";\nexport default {};',
      ],
      ["package/agents/directorate_liaison.md", "# Liaison"],
      ["package/skills/directorate-lenses/SKILL.md", "# Lenses"],
    ]);

  const requiredAssets = [
    "agents/directorate_liaison.md",
    "skills/directorate-lenses/SKILL.md",
  ];

  assert.deepEqual(validatePackedArchive(baseFiles(), requiredAssets), []);

  const missingExport = baseFiles();
  missingExport.delete("package/src/rpc.ts");
  assert.match(
    validatePackedArchive(missingExport, requiredAssets).join("\n"),
    /export target "\.\/src\/rpc\.ts" is missing/u
  );

  const missingAsset = baseFiles();
  missingAsset.delete("package/skills/directorate-lenses/SKILL.md");
  assert.match(
    validatePackedArchive(missingAsset, requiredAssets).join("\n"),
    /required bundled asset "skills\/directorate-lenses\/SKILL\.md" is missing/u
  );

  const catalogLeak = baseFiles();
  catalogLeak.set(
    "package/package.json",
    validManifest.replace('"4.1.0"', '"catalog:"')
  );
  assert.match(
    validatePackedArchive(catalogLeak, requiredAssets).join("\n"),
    /unresolved peerDependencies\.effect range "catalog:"/u
  );

  const extraDistChunk = baseFiles();
  extraDistChunk.set("package/dist/shared-chunk.js", "export const x = 1;");
  assert.match(
    validatePackedArchive(extraDistChunk, requiredAssets).join("\n"),
    /unexpected extra dist output "package\/dist\/shared-chunk\.js"/u
  );

  const leakedAgentsMd = baseFiles();
  leakedAgentsMd.set("package/src/AGENTS.md", "# internal");
  assert.match(
    validatePackedArchive(leakedAgentsMd, requiredAssets).join("\n"),
    /package\/src\/AGENTS\.md must be excluded/u
  );
});

const loadAlone = async (modulePath: string) => {
  const url = Bun.pathToFileURL(path.join(packageRoot, modulePath)).href;

  try {
    const { stderr, stdout } = await runAsync(
      [
        "node",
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
  assert.ok(
    diagnostics[1]?.startsWith(`${fixture} wrote to stderr:\n`) === true
  );
  assert.match(diagnostics.join("\n"), /Warning: import warning/u);
});

test("the isolated import retains stderr when the child fails", async () => {
  const missing = "test/package-fixtures/missing.mjs";
  const failures = await loadAlone(missing);

  assert.equal(failures.length, 1);
  assert.ok(
    failures[0]?.startsWith(`${missing} failed to load on its own:\n`) === true
  );
  assert.match(failures.join("\n"), /Error \[ERR_MODULE_NOT_FOUND\]/u);
});

const REQUIRED_EXPORTS = {
  "@rc312/opencode-directorate": "default",
  "@rc312/opencode-directorate/rpc": "DirectorateRpc",
  "@rc312/opencode-directorate/tui": "default",
};

test("the installed Effect is the version OpenCode runs plugins on", async () => {
  const effect = Schema.decodeUnknownSync(
    Schema.Struct({ version: Schema.String })
  )(await Bun.file(Bun.resolveSync("effect/package.json", packageRoot)).json());

  const host = Schema.decodeUnknownSync(
    Schema.Struct({ dependencies: DependencyMapSchema })
  )(
    await Bun.file(
      Bun.resolveSync("@opencode/plugin/package.json", packageRoot)
    ).json()
  );

  assert.equal(effect.version, host.dependencies["effect"]);
});

test("the workspace and its adapters resolve one physical Effect installation", async () => {
  await Effect.runPromise(
    Effect.gen(function* singleEffectInstallation() {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;

      const rootEffect = yield* fs.realPath(
        Bun.resolveSync("effect/package.json", repoRoot)
      );

      const workspaceEffect = yield* fs.realPath(
        Bun.resolveSync("effect/package.json", packageRoot)
      );

      assert.equal(
        workspaceEffect,
        rootEffect,
        "packages/opencode-directorate"
      );

      for (const adapter of [
        "@effect/platform-node",
        "@effect/platform-node-shared",
        "@xstate/effect",
      ]) {
        const adapterManifest = yield* fs.realPath(
          Bun.resolveSync(`${adapter}/package.json`, packageRoot)
        );

        const adapterEffect = yield* fs.realPath(
          Bun.resolveSync("effect/package.json", paths.dirname(adapterManifest))
        );

        assert.equal(adapterEffect, rootEffect, adapter);
      }
    }).pipe(Effect.provide(platform))
  );
});

test("published entries provide their required runtime exports", async () => {
  await Promise.all(
    Object.entries(REQUIRED_EXPORTS).map(async ([specifier, name]) => {
      // Resolve through the package's exports map as a consumer would.
      const entry: unknown = await import(specifier);
      assert.ok(entry !== null && Predicate.isObject(entry));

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
