import assert from "node:assert/strict";
import path from "node:path";

import { Schema } from "effect";

import type { FreshConsumer } from "./package-fixtures/fresh-consumer.ts";
import { probeSync, runAsync } from "./process.ts";

export const registry = "https://registry.npmjs.org";

const Pins = Schema.Record(Schema.String, Schema.String);
const ExportTargets = Schema.Record(Schema.String, Schema.String);

export const PackedManifest = Schema.Struct({
  dependencies: Pins,
  exports: Schema.Record(
    Schema.String,
    Schema.Union([Schema.String, ExportTargets])
  ),
  name: Schema.Literal("@rc312/opencode-directorate"),
  peerDependencies: Pins,
  version: Schema.String,
});

export const readArchiveTextFiles = async (bytes: Uint8Array) => {
  const entries = await new Bun.Archive(bytes).files();

  const files = await Promise.all(
    [...entries].map(async ([name, file]) => [name, await file.text()] as const)
  );

  return new Map(files);
};

export const readPackageArtifact = async (tarball: string) => {
  const bytes = await Bun.file(tarball).bytes();
  const entries = await new Bun.Archive(bytes).files();
  const manifestFile = entries.get("package/package.json");
  assert.ok(manifestFile, "The archive has no package/package.json");

  const manifest = Schema.decodeSync(Schema.fromJsonString(PackedManifest))(
    await manifestFile.text()
  );

  const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

  return { entries, manifest, sha256 };
};

export const assertInstalledArtifact = async (
  { entries }: Awaited<ReturnType<typeof readPackageArtifact>>,
  directory: string
) => {
  await Promise.all(
    [...entries].map(async ([member, archived]) => {
      const name = member.slice("package/".length);
      assert.ok(
        member.startsWith("package/") &&
          name !== "" &&
          !name.split("/").includes(".."),
        `Unexpected tar member: ${member}`
      );
      const installed = await Bun.file(path.join(directory, name)).bytes();
      assert.deepEqual(installed, await archived.bytes(), `Packed ${name}`);
    })
  );
};

const compile = (file: string) => [
  process.execPath,
  "--no-install",
  "./node_modules/tsrs/bin/tsrs",
  "--pretty",
  "false",
  "-p",
  `${file}.json`,
];

export const verifyArtifactEntrypoints = async (
  { env, root }: FreshConsumer,
  manifest: typeof PackedManifest.Type
) => {
  const {
    artifactClientBundleWitness,
    artifactMigrationWitness,
    retiredArtifactImports,
  } = await import("./client-signatures.ts");

  assert.deepEqual(Object.keys(manifest.exports).toSorted(), [
    ".",
    "./gui-experimental",
    "./rpc",
    "./tui",
  ]);
  const entry = "./migration.ts";
  const clients = "./clients.mjs";
  const retired = "./retired.ts";
  await Bun.write(
    path.join(root, entry),
    artifactMigrationWitness(manifest.name)
  );
  const imports = retiredArtifactImports(manifest.name);
  await Bun.write(
    path.join(root, clients),
    artifactClientBundleWitness(manifest.name)
  );
  await Bun.write(
    path.join(root, "gui-bundle.ts"),
    Bun.file(new URL("gui-bundle.ts", import.meta.url))
  );
  await Bun.write(path.join(root, retired), `${imports.join("\n")}\n`);

  const compilerOptions = {
    allowJs: true,
    allowImportingTsExtensions: true,
    exactOptionalPropertyTypes: true,
    module: "NodeNext",
    noEmit: true,
    skipLibCheck: true,
    strict: true,
    target: "ESNext",
    types: ["node"],
  };

  await Promise.all(
    [entry, clients, retired].map(
      async (file) =>
        await Bun.write(
          path.join(root, `${file}.json`),
          JSON.stringify({
            compilerOptions:
              file === clients
                ? { ...compilerOptions, checkJs: true, noImplicitAny: false }
                : compilerOptions,
            files: [file],
          })
        )
    )
  );

  const options = { cwd: root, env, timeout: 60_000 };

  await Promise.all(
    [entry, clients].map(async (source) => {
      const compiled = await runAsync(compile(source), options);
      assert.equal(compiled.stdout + compiled.stderr, "");
    })
  );

  const negative = probeSync(compile(retired), options);
  assert.equal(negative.exitCode, 2, negative.stdout + negative.stderr);
  assert.equal(negative.stderr, "");
  const removed = ["platformLayer", "Platform", "SettingsView", "WriteResult"];

  const diagnostics = negative.stdout
    .trimEnd()
    .split("\n")
    .map((line) =>
      /^retired\.ts\((?<line>\d+),\d+\): error TS(?:2305|2614): Module '.+' has no exported member '(?<name>\w+)'\.(?: Did you mean to use '.+' instead\?)?$/u
        .exec(line)
        ?.slice(1)
    );

  assert.deepEqual(
    diagnostics,
    removed.map((exported, index) => [String(index + 1), exported]),
    negative.stdout
  );

  const execution = await runAsync(
    [process.execPath, "--no-install", entry],
    options
  );

  assert.equal(execution.stderr, "");
  assert.equal(
    execution.stdout,
    "artifact entrypoints and migrations verified\n"
  );

  const bundles = await runAsync(
    [process.execPath, "--no-install", clients],
    options
  );

  assert.equal(bundles.stderr, "");
  assert.equal(bundles.stdout, "artifact client bundle entrypoints verified\n");
};
