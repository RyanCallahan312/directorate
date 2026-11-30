import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { scanModule } from "../../packages/opencode-directorate/test/architecture-graph.ts";
import { controls } from "../../packages/opencode-directorate/test/controls/catalog.ts";
import type { Control } from "../../packages/opencode-directorate/test/controls/control.ts";
import {
  isModule,
  ownershipCitations,
  requireTracked,
} from "./ownership-citations.ts";
import { chartOwner, fileOwner } from "./ownership-rules.ts";
import type { Owner } from "./ownership-rules.ts";

export const root = fileURLToPath(new URL("../../", import.meta.url));
export const packageDir = "packages/opencode-directorate";
const manifest = "refactor/ownership.json";
const lintConfig = "oxlint.config.ts";
const chartDir = "src/statecharts/";

const isChart = (file: string) =>
  file.startsWith(chartDir) && file.endsWith(".mmd");

const isTest = (file: string) =>
  file.startsWith("test/") && /\.test\.[cm]?[jt]sx?$/u.test(file);

const isSource = (file: string) => file.startsWith("src/");
const sorted = (values: Iterable<string>) => [...new Set(values)].toSorted();

export const trackedPaths = (cwd: string) =>
  execFileSync(
    "git",
    [
      "ls-files",
      "--cached",
      "--deduplicate",
      "-z",
      "--",
      `${packageDir}/src`,
      `${packageDir}/test`,
      lintConfig,
    ],
    { cwd, encoding: "utf-8" }
  )
    .split("\0")
    .filter(Boolean)
    .map((file) =>
      file.startsWith(`${packageDir}/`)
        ? file.slice(packageDir.length + 1)
        : file
    )
    .toSorted();

// shortcut: this follows the repository's formatted relative imports and known
// reload/runner entry points; use a resolver if the package introduces aliases.
const importsOf = (file: string, text: string) => [
  ...scanModule(file, text).imports.flatMap(({ local, target }) =>
    local ? [target.split(/[?#]/u)[0] ?? target] : []
  ),
  // Reload tests deliberately import fresh copies using a computed URL query.
  ...[...text.matchAll(/\bimport\(`(?<file>\.{1,2}\/[^`$?]+)\?[^`]*`\)/gu)].map(
    ({ groups }) =>
      path.posix.join(path.posix.dirname(file), groups?.file ?? "")
  ),
];

const sourceClosure = (
  entry: string,
  graph: ReadonlyMap<string, readonly string[]>
) => {
  const seen = new Set([entry]);
  const queue = [entry];

  for (const file of queue) {
    for (const next of graph.get(file) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }

  return sorted([...seen].filter(isSource));
};

// Real reads and child entry points that are not import specifiers.
const runtimeReads = (
  files: readonly string[],
  chartSources: Iterable<readonly string[]>
) => {
  const modules = files.filter((file) => isSource(file) && isModule(file));
  const charts = files.filter(isChart);

  return new Map([
    ["test/architecture.test.ts", modules],
    [
      "test/statecharts-conformance.test.ts",
      [...modules, ...charts, `${chartDir}README.md`],
    ],
    [
      "test/statecharts-citations.test.ts",
      [...charts, ...[...chartSources].flat()],
    ],
    ["test/records-lease.test.ts", ["test/records-lease-holder.ts"]],
    ["test/smoke-bun.test.ts", ["test/smoke-bun.ts"]],
  ]);
};

const controlRows = (
  catalog: readonly Control[],
  files: ReadonlySet<string>,
  testDeps: ReadonlyMap<string, readonly string[]>,
  owners: ReadonlyMap<string, Owner>
) => {
  const rows = new Map<
    string,
    {
      owner: Owner;
      edits: readonly string[];
      guards: Control["guards"];
    }
  >();

  const deps = new Map<string, readonly string[]>();

  for (const { id, edits, guards } of catalog) {
    if (rows.has(id)) {
      throw new Error(`Control ${id}: duplicate id in the control catalog.`);
    }

    const targets = sorted(
      edits.map(({ file }) => requireTracked(files, file, `Control ${id} edit`))
    );

    const editOwners = new Set(targets.map((file) => owners.get(file)));
    const [soleOwner] = editOwners;

    const owner =
      editOwners.size === 1 ? (soleOwner ?? "orchestrator") : "orchestrator";

    const guardSources = guards.flatMap(({ file, title }) => {
      const dependencies = testDeps.get(file);

      if (dependencies === undefined) {
        throw new Error(
          `Control ${id} guard "${title}": ${file} is not a tracked test.`
        );
      }

      return dependencies;
    });

    rows.set(id, { edits: targets, guards, owner });
    deps.set(id, sorted([...targets.filter(isSource), ...guardSources]));
  }

  return {
    deps,
    rows: Object.fromEntries(
      [...rows].toSorted(([a], [b]) => (a < b ? -1 : Number(a !== b)))
    ),
  };
};

// Group sources with identical reverse dependencies to keep the index readable
// without repeating every plugin-wide test and control for each source module.
const reverseIndex = (
  files: readonly string[],
  dependencies: ReadonlyMap<string, readonly string[]>
) => {
  const bySource = new Map<string, string[]>();

  for (const file of files.filter(isSource)) {
    bySource.set(file, []);
  }

  for (const [dependent, sources] of dependencies) {
    for (const source of sources) {
      bySource.get(source)?.push(dependent);
    }
  }

  const groups = new Map<string, { sources: string[]; usedBy: string[] }>();

  for (const [source, dependents] of bySource) {
    if (dependents.length === 0) {
      continue;
    }

    const usedBy = sorted(dependents);
    const key = JSON.stringify(usedBy);
    const existing = groups.get(key);

    if (existing === undefined) {
      groups.set(key, { sources: [source], usedBy });
    } else {
      existing.sources.push(source);
    }
  }

  return [...groups.values()];
};

export const buildOwnership = (
  paths: readonly string[],
  readFile: (file: string) => string,
  catalog: readonly Control[]
) => {
  const files = new Set(paths);
  const text = new Map<string, string>();

  const read = (file: string) => {
    const cached = text.get(file);

    if (cached !== undefined) {
      return cached;
    }

    const contents = readFile(file);

    text.set(file, contents);

    return contents;
  };

  const charts = new Map<
    string,
    { owner: Owner; sources: string[]; tests: string[] }
  >();

  const citationsFor = ownershipCitations(files, read);

  for (const file of paths.filter(isChart)) {
    const sources = citationsFor("Source", file);

    charts.set(file, {
      owner: chartOwner(path.posix.basename(file), sources),
      sources: sorted(sources.map((citation) => citation.file)),
      tests: sorted(
        citationsFor("Tests", file).map((citation) => citation.file)
      ),
    });
  }

  const owners = new Map(
    files
      .values()
      .filter((file) => file !== lintConfig)
      .map((file): [string, Owner] => [
        file,
        charts.get(file)?.owner ?? fileOwner(file),
      ])
  );

  const reads = runtimeReads(
    paths,
    [...charts.values()].map(({ sources }) => sources)
  );

  const graph = new Map(
    files
      .values()
      .filter(isModule)
      .map((file) => {
        const imports = importsOf(file, read(file)).flatMap((target) => {
          const local =
            file === lintConfig && target.startsWith(`${packageDir}/`)
              ? target.slice(packageDir.length + 1)
              : target;

          // The architecture test embeds this import as input to the graph scanner.
          if (
            file === "test/architecture.test.ts" &&
            local === "test/later.ts"
          ) {
            return [];
          }

          return isSource(local) || local.startsWith("test/")
            ? [requireTracked(files, local, `${file} imports`)]
            : [];
        });

        return [
          file,
          sorted([
            ...imports,
            ...(reads.get(file) ?? []).filter((target) => files.has(target)),
          ]),
        ];
      })
  );

  const testDeps = new Map(
    files
      .values()
      .filter(isTest)
      .map((file) => [file, sourceClosure(file, graph)])
  );

  const { rows, deps } = controlRows(catalog, files, testDeps, owners);

  return {
    chartTests: Object.fromEntries(
      [...charts].map(([file, { tests }]) => [file, tests])
    ),
    controls: rows,
    dependents: {
      charts: reverseIndex(
        paths,
        new Map([...charts].map(([file, { sources }]) => [file, sources]))
      ),
      config: reverseIndex(
        paths,
        new Map([[lintConfig, (graph.get(lintConfig) ?? []).filter(isSource)]])
      ),
      controls: reverseIndex(paths, deps),
      tests: reverseIndex(paths, testDeps),
    },
    owners: Object.fromEntries(owners),
  };
};

export const checkOwnership = (current: string, generated: string) => {
  if (current !== generated) {
    const existing = current.split("\n");
    const expected = generated.split("\n");

    const changed = expected.findIndex(
      (line, index) => existing[index] !== line
    );

    const detail =
      changed === -1
        ? " Unexpected content at the end."
        : ` First difference at line ${changed + 1}: expected ${expected[changed]?.trim()}.`;

    throw new Error(
      `${manifest} is stale or missing.${detail} Run node tools/refactor/ownership.ts and review the diff.`
    );
  }
};

const main = () => {
  const args = process.argv.slice(2);

  if (args.length > 1 || (args.length === 1 && args[0] !== "--check")) {
    throw new Error("Usage: node tools/refactor/ownership.ts [--check]");
  }

  const files = trackedPaths(root);

  const absolute = (file: string) =>
    path.join(root, file === lintConfig ? file : `${packageDir}/${file}`);

  for (const file of files) {
    if (!existsSync(absolute(file))) {
      throw new Error(
        `${file}: tracked but missing from the worktree. Stage its removal or restore it.`
      );
    }
  }

  const result = buildOwnership(
    files,
    (file) => readFileSync(absolute(file), "utf-8"),
    controls
  );

  const generated = execFileSync(
    "bun",
    ["run", "oxfmt", `--stdin-filepath=${manifest}`],
    {
      cwd: root,
      encoding: "utf-8",
      input: JSON.stringify(result, null, 2),
    }
  );

  const target = path.join(root, manifest);

  if (args[0] === "--check") {
    checkOwnership(
      existsSync(target) ? readFileSync(target, "utf-8") : "",
      generated
    );
  } else {
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, generated);
  }
};

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
