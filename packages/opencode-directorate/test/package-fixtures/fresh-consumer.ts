import assert from "node:assert/strict";
import path from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { Effect, FileSystem, Schema } from "effect";

import workspace from "../../../../package.json" with { type: "json" };
import { isolatedTestEnv } from "../env.ts";
import { assertInstalledArtifact, registry } from "../package-artifact.ts";
import type { readPackageArtifact } from "../package-artifact.ts";
import { runAsync } from "../process.ts";

export const candidateOpenCode = workspace.catalog["@opencode/plugin"];

const registryEntries = Schema.Struct({
  packages: Schema.Record(Schema.String, Schema.Array(Schema.Unknown)),
});

const packageIdentity = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
});

const exactVersion = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u;

export const releaseSandbox = Effect.fnUntraced(function* makeReleaseSandbox(
  repo: string
) {
  const fs = yield* FileSystem.FileSystem;

  const temporary = yield* fs.makeTempDirectoryScoped({
    prefix: "directorate-release-consumer-",
  });

  const root = yield* fs.realPath(temporary);
  const checkout = yield* fs.realPath(repo);
  assert.ok(
    !`${root}${path.sep}`.startsWith(`${checkout}${path.sep}`),
    "Release consumer must be outside repository ancestry; set TMPDIR to an external directory"
  );

  return root;
});

export const freshRegistryInstall = async (
  root: string,
  manifest: {
    readonly dependencies: Readonly<Record<string, string>>;
    readonly imports?: Readonly<Record<string, string>>;
    readonly overrides?: Readonly<Record<string, string>>;
  },
  env = isolatedTestEnv(root)
) => {
  const config = path.join(root, "bunfig.toml");
  await Bun.write(config, `[install]\nregistry = "${registry}"\n`);
  await Bun.write(
    path.join(root, "package.json"),
    JSON.stringify({ ...manifest, private: true, type: "module" })
  );
  assert.ok(!(await Bun.file(path.join(root, "bun.lock")).exists()));
  assert.ok(!(await Bun.file(path.join(root, "bun.lockb")).exists()));

  // The cache, config, lockfile and installation are created for this run.
  // Bun reports normal resolution progress (and lockfile creation) on stderr.
  const { stderr } = await runAsync(
    [
      process.execPath,
      "install",
      "--ignore-scripts",
      `--config=${config}`,
      "--no-cache",
      "--cache-dir",
      path.join(root, "cache"),
      "--backend",
      "copyfile",
      "--linker",
      "hoisted",
      "--save-text-lockfile",
    ],
    { cwd: root, env, timeout: 120_000 }
  );

  assert.match(
    stderr,
    /^Resolving dependencies\nResolved, downloaded and extracted \[\d+\]\nSaved lockfile\n$/u
  );

  const lock = path.join(root, "bun.lock");

  const decoded = Schema.decodeUnknownSync(registryEntries)(
    Bun.JSONC.parse(await Bun.file(lock).text())
  );

  return decoded.packages;
};

export const nativeHostPackage = () => {
  const { arch, platform } = process;
  assert.ok(
    (platform === "darwin" || platform === "linux") &&
      (arch === "arm64" || arch === "x64"),
    `The OpenCode release smoke requires a macOS or glibc Linux arm64/x64 PTY, got ${platform}/${arch}`
  );

  return `@opencode/cli-${platform}-${arch}`;
};

type Artifact = Awaited<ReturnType<typeof readPackageArtifact>>;

export const installFreshConsumer = async (
  root: string,
  tarball: string,
  artifact: Artifact
) => {
  const { manifest } = artifact;
  const host = nativeHostPackage();

  const pins = {
    ...manifest.dependencies,
    ...manifest.peerDependencies,
    "@types/node": workspace.catalog["@types/node"],
    [host]: candidateOpenCode,
    "solid-js": workspace.catalog["solid-js"],
    tsrs: workspace.catalog.tsrs,
  };

  assert.equal(pins["@opencode/plugin"], candidateOpenCode);
  assert.equal(pins["@opencode/schema"], candidateOpenCode);

  const env = isolatedTestEnv(root);

  const lock = await freshRegistryInstall(
    root,
    {
      dependencies: {
        [manifest.name]: tarball,
        "@types/node": pins["@types/node"],
        [host]: candidateOpenCode,
        "solid-js": pins["solid-js"],
        tsrs: pins.tsrs,
      },
    },
    env
  );

  assert.equal(lock[manifest.name]?.[0], `${manifest.name}@${tarball}`);

  const modules = path.join(root, "node_modules");
  const directory = path.join(modules, manifest.name);

  const fs = await Effect.runPromise(
    FileSystem.FileSystem.pipe(Effect.provide(NodeFileSystem.layer))
  );

  assert.equal(await Effect.runPromise(fs.realPath(directory)), directory);
  await assertInstalledArtifact(artifact, directory);

  await Promise.all(
    Object.entries(pins).map(async ([name, version]) => {
      assert.match(version, exactVersion, `Expected an exact ${name} version`);
      const entry = lock[name];
      assert.equal(entry?.[0], `${name}@${version}`);
      assert.equal(entry?.[1], "", `${name} must use the configured registry`);
      assert.match(String(entry?.[3]), /^sha512-[a-z0-9+/=]+$/iu);
      const location = path.join(modules, name);
      assert.equal(await Effect.runPromise(fs.realPath(location)), location);

      const resolved = Schema.decodeUnknownSync(packageIdentity)(
        await Bun.file(path.join(location, "package.json")).json()
      );

      assert.deepEqual(resolved, { name, version });
    })
  );

  const resolutions = {
    [manifest.name]: manifest.name,
    "@effect/platform-node/NodeFileSystem": "@effect/platform-node",
    "@opencode/plugin/effect": "@opencode/plugin",
    "@opencode/schema/rpc": "@opencode/schema",
    "@xstate/effect": "@xstate/effect",
    effect: "effect",
    "jsonc-parser": "jsonc-parser",
    xstate: "xstate",
  };

  // Resolve from the installed plugin as well as the consumer; a nested
  // install cannot silently substitute a different runtime for the plugin.
  await Promise.all(
    Object.entries(resolutions).map(async ([specifier, name]) => {
      const fromConsumer = Bun.resolveSync(specifier, root);

      const fromPlugin = Bun.resolveSync(
        specifier,
        path.join(directory, "src")
      );

      assert.equal(fromPlugin, fromConsumer);
      const origin = await Effect.runPromise(fs.realPath(fromConsumer));
      assert.ok(origin.startsWith(`${path.join(modules, name)}${path.sep}`));
    })
  );

  const installedEffect = Bun.resolveSync("effect", root);

  for (const name of [
    "@effect/platform-node",
    "@effect/platform-node-shared",
    "@opencode/plugin",
    "@opencode/schema",
  ]) {
    assert.equal(
      Bun.resolveSync("effect", path.join(modules, name)),
      installedEffect,
      `${name} must share the consumer's Effect installation`
    );
  }

  await Bun.write(
    path.join(root, "platform.mjs"),
    `import { Effect, FileSystem } from "effect";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
const result = await Effect.runPromise(Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString("platform-witness", "file I/O from installed adapter");
  return yield* fs.readFileString("platform-witness");
}).pipe(Effect.provide(NodeFileSystem.layer)));
console.log(result);
`
  );

  const result = await runAsync(
    [process.execPath, "--no-install", "./platform.mjs"],
    { cwd: root, env, timeout: 15_000 }
  );

  assert.equal(result.stderr, "");
  assert.equal(result.stdout, "file I/O from installed adapter\n");

  const executable = path.join(modules, host, "bin/opencode");
  assert.equal(await Effect.runPromise(fs.realPath(executable)), executable);

  return { directory, env, executable, modules, pins, root };
};

export type FreshConsumer = Awaited<ReturnType<typeof installFreshConsumer>>;
