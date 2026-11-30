import path from "node:path";

import { Schema } from "effect";

import { requireTracked } from "./ownership-citations.ts";

export const packageDir = "packages/opencode-directorate";
export const lintConfig = "oxlint.config.ts";

export const rootInputs = [
  lintConfig,
  "opencode.jsonc",
  "tools/ci-bun-test.ts",
];

export const packageInputs = [
  "ARCHITECTURE.md",
  "agents",
  "directorate.example.json",
  "package.json",
  "skills",
  "vite.config.ts",
];

export const guiBundle = "dist/gui-experimental.cjs";

export const isExternalInput = (file: string) =>
  rootInputs.includes(file) ||
  packageInputs.some((input) => file === input || file.startsWith(`${input}/`));

const readPackage = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      exports: Schema.Record(
        Schema.String,
        Schema.String.check(Schema.isPattern(/^\.\//u))
      ),
    })
  )
);

// shortcut: the project registers the package in a literal top-level list; use a JSONC parser if the config grows more complex.
const registersLocalPlugin = (text: string) =>
  /^[ \t]*"plugins"\s*:\s*\[(?<plugins>[^\]]*)\]/mu
    .exec(text)
    ?.groups?.plugins?.includes(JSON.stringify(`./${packageDir}`)) === true;

export const packageDependencies = (
  files: ReadonlySet<string>,
  read: (file: string) => string
) => {
  const vite = "vite.config.ts";
  const pkg = "package.json";
  const opencode = "opencode.jsonc";

  const entry = files.has(vite)
    ? /\bgui\(\{\s*entry:\s*["'](?<entry>[^"']+)["']/u.exec(read(vite))?.groups
        ?.entry
    : undefined;

  const graph = new Map<string, readonly string[]>();
  const config = new Map<string, readonly string[]>();

  if (files.has(vite)) {
    if (entry === undefined) {
      throw new Error(`${vite}: expected a literal entry in the gui plugin.`);
    }

    const source = requireTracked(files, path.posix.normalize(entry), vite);
    graph.set(guiBundle, [vite, source]);
    config.set(vite, [source]);
  }

  if (files.has(pkg)) {
    const { exports } = readPackage(read(pkg));

    const targets = Object.values(exports)
      .map((target) => path.posix.normalize(target))
      .flatMap((file) =>
        graph.has(file)
          ? [file, ...(graph.get(file) ?? [])]
          : [requireTracked(files, file, pkg)]
      );

    config.set(pkg, targets);

    if (files.has(opencode) && registersLocalPlugin(read(opencode))) {
      const main = exports["."];

      if (main === undefined) {
        throw new Error(
          `${opencode}: the local plugin needs the package's "." export.`
        );
      }

      config.set(opencode, [pkg, path.posix.normalize(main)]);
    }
  }

  return { config, graph };
};

const agentFiles = ["auditor", "compliance", "liaison", "seat"].map(
  (agent) => `agents/directorate_${agent}.md`
);

const skill = "skills/directorate-lenses/SKILL.md";

// Indirect reads are attached to the consumer, not every importer of a helper that can perform the read.
export const runtimeDependencies = (
  files: ReadonlySet<string>,
  read: (file: string) => string
) => {
  const contracts = "test/contracts.test.ts";
  const fixtureNames = files.has(contracts) ? read(contracts) : "";

  const fixtures = [...files].filter((file) => {
    if (!file.startsWith("test/stored/")) {
      return false;
    }

    const name = path.posix
      .basename(file)
      .replace(/\.expected\.json$/u, ".json");

    return fixtureNames.includes(JSON.stringify(name));
  });

  return new Map([
    ["src/feature/agents/registration.ts", [...agentFiles, skill]],
    [
      "test/plugin-setup.test.ts",
      [...files].filter((file) =>
        /^skills\/directorate-lenses\/references\/[^/]+\.md$/u.test(file)
      ),
    ],
    ["test/plugin-settings.test.ts", ["directorate.example.json", guiBundle]],
    [
      "test/architecture.test.ts",
      [
        "ARCHITECTURE.md",
        guiBundle,
        "test/architecture-fixtures/noisy.mjs",
        ...[...files].filter((file) => file.startsWith("test/layout/")),
      ],
    ],
    ["test/contracts.test.ts", fixtures],
    [
      "test/controls/harness.test.ts",
      [
        "test/controls/run.ts",
        "test/controls/reporter.ts",
        "test/changed.ts",
        "test/ci/node-diagnostic.ts",
      ],
    ],
    ["test/ci/run.test.ts", ["test/harness.test.ts"]],
    ["test/records-fixes.test.ts", ["test/stored/ledger.json"]],
    ["test/records-journal.test.ts", ["test/stored/ledger.json"]],
    ["test/surface.test.ts", ["test/stored/surface.json"]],
    ["test/records-lease.test.ts", ["test/records-lease-holder.ts"]],
    [
      "test/smoke-bun.test.ts",
      ["package.json", "tools/ci-bun-test.ts", "test/smoke-bun.ts"],
    ],
  ]);
};
