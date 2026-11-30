import path from "node:path";

import { decodePackageExports } from "../../packages/opencode-directorate/test/ci/package-exports.ts";
import { requireTracked } from "./ownership-citations.ts";

export const packageDir = "packages/opencode-directorate";
export const lintConfig = "oxlint.config.ts";
const compilerPatch = "patches/typescript@7.0.2.patch";

export const rootInputs = [
  lintConfig,
  compilerPatch,
  "opencode.jsonc",
  "tools/ci-bun-test.ts",
  "tsconfig.base.json",
];

export const packageInputs = [
  "ARCHITECTURE.md",
  "agents",
  "directorate.example.json",
  "layout",
  "package.json",
  "skills",
  "tsconfig.json",
  "vite.config.ts",
];

export const guiBundle = "dist/gui-experimental.cjs";

export const isExternalInput = (file: string) =>
  rootInputs.includes(file) ||
  packageInputs.some((input) => file === input || file.startsWith(`${input}/`));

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
    const { exports } = decodePackageExports(read(pkg));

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

  const entryTests = new Map<string, readonly string[]>([
    ["test/blackbox/host.test.ts", []],
    ["test/blackbox/file-order.test.ts", []],
    [
      "test/blackbox/oracle-child.test.ts",
      [
        "test/blackbox/oracle-child.ts",
        "test/blackbox/oracle-world.fixture.ts",
      ],
    ],
  ]);

  const fixtures = [...files].filter((file) => {
    if (!file.startsWith("test/stored/")) {
      return false;
    }

    const name = path.posix
      .basename(file)
      .replace(/\.expected\.json$/u, ".json");

    return fixtureNames.includes(JSON.stringify(name));
  });

  return new Map<string, readonly string[]>([
    ["src/feature/agents/registration.ts", [...agentFiles, skill]],
    [
      "test/plugin-setup.test.ts",
      [...files].filter((file) =>
        /^skills\/directorate-lenses\/references\/[^/]+\.md$/u.test(file)
      ),
    ],
    ["test/plugin-settings.test.ts", ["directorate.example.json", guiBundle]],
    [
      "test/architecture-graph.ts",
      [...files].filter(
        (file) => file.startsWith("layout/") && file.endsWith(".json")
      ),
    ],
    [
      "test/architecture.test.ts",
      ["ARCHITECTURE.md", guiBundle, "test/architecture-fixtures/noisy.mjs"],
    ],
    ["test/contracts.test.ts", fixtures],
    ...entryTests
      .entries()
      .filter(([file]) => files.has(file))
      .map(([file, helpers]) => {
        const entry = decodePackageExports(read("package.json")).exports["."];

        if (entry === undefined) {
          throw new Error(`${file}: missing public package entry`);
        }

        return [
          file,
          ["package.json", path.posix.normalize(entry), ...helpers],
        ] as const;
      }),
    ["test/blackbox/oracle-child.ts", ["test/blackbox/oracle-worker.ts"]],
    [
      "test/wire/revisions.ts",
      [
        "test/arbitraries.ts",
        "test/arbitraries/machines.ts",
        "test/wire/bindings.ts",
        "test/wire/v0.2.0-bindings.ts.txt",
        "test/wire/worker.ts",
        ...[...files].filter((file) => file.startsWith("test/stored/")),
      ],
    ],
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
    [
      "test/reload-overlap.test.ts",
      ["src/index.ts", "test/overlap/run.ts", "test/overlap/stuck-worker.ts"],
    ],
    ["test/overlap/worker.ts", ["test/overlap/supervise.ts"]],
    ["test/native-compiler-lifecycle.test.ts", [compilerPatch]],
    [
      "test/native-compiler-close-failures.test.ts",
      ["test/compiler-lifecycle-fixtures/close.mjs"],
    ],
    [
      "test/compiler-lifecycle-fixtures/close.mjs",
      [compilerPatch, "tsconfig.json", "tsconfig.base.json"],
    ],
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
