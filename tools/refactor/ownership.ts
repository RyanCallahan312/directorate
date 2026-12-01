import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { controls } from "../../packages/opencode-directorate/test/controls/catalog.ts";
import type {
  CompileGuard,
  Control,
} from "../../packages/opencode-directorate/test/controls/control.ts";
import {
  isModule,
  ownershipCitations,
  requireTracked,
} from "./ownership-citations.ts";
import {
  isExternalInput,
  lintConfig,
  packageDependencies,
  packageDir,
  packageInputs,
  rootInputs,
  runtimeDependencies,
} from "./ownership-dependencies.ts";
import { indexImports } from "./ownership-imports.ts";
import { chartOwner, fileOwner, isCompileFixture } from "./ownership-rules.ts";
import type { Owner } from "./ownership-rules.ts";

export { packageDir } from "./ownership-dependencies.ts";

export const root = fileURLToPath(new URL("../../", import.meta.url));
const manifest = "refactor/ownership.json";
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
      ...packageInputs.map((file) => `${packageDir}/${file}`),
      ...rootInputs,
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

const dependencyClosure = (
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

  seen.delete(entry);

  return sorted(seen);
};

// Real reads and child entry points that are not import specifiers.
const runtimeReads = (
  files: readonly string[],
  chartSources: Iterable<readonly string[]>
) => {
  const modules = files.filter((file) => isSource(file) && isModule(file));
  const charts = files.filter(isChart);
  const project = ["tsconfig.json", "tsconfig.base.json", "package.json"];

  const compilerInputs = [
    ...modules.filter((file) => /\.(?:[cm]?ts|tsx)$/u.test(file)),
    ...project,
  ];

  const fixturesIn = (directory: string) =>
    files.filter(
      (file) =>
        file.startsWith(`test/architecture-fixtures/${directory}/`) &&
        isModule(file)
    );

  const semantic = files.filter((file) =>
    /^test\/architecture-semantic(?:-(?:binding-provide|branches|completion|seal|ship|snapshots))?\.test\.(?:[cm]?ts|tsx)$/u.test(
      file
    )
  );

  return new Map<string, readonly string[]>([
    ["test/arbitraries.test.ts", [...compilerInputs, "test/stored/ship.json"]],
    [
      "test/architecture.test.ts",
      [...modules, ...project, ...fixturesIn("export-collisions")],
    ],
    ...semantic.map(
      (file) =>
        [
          file,
          file.startsWith("test/architecture-semantic.test.")
            ? [...compilerInputs, ...fixturesIn("semantic")]
            : compilerInputs,
        ] as const
    ),
    [
      "test/statecharts-conformance.test.ts",
      [
        ...compilerInputs,
        ...charts,
        `${chartDir}README.md`,
        "test/architecture-fixtures/machine-aliases.mts",
        "test/architecture-fixtures/machine-factory.cts",
      ],
    ],
    [
      "test/statecharts-citations.test.ts",
      [...charts, ...[...chartSources].flat()],
    ],
  ]);
};

type OwnershipControl = Pick<Control, "id"> &
  (
    | (Pick<Control, "edits" | "guards"> & { readonly compile?: never })
    | {
        readonly compile: CompileGuard;
        readonly edits?: readonly [];
        readonly guards?: readonly [];
      }
  );

const compileDependencies = (
  id: string,
  pin: CompileGuard,
  files: ReadonlySet<string>,
  graph: ReadonlyMap<string, readonly string[]>,
  owners: ReadonlyMap<string, Owner>
) => {
  const twins = sorted([pin.positive, pin.negative]);

  if (twins.length !== 2) {
    throw new Error(`Control ${id}: expected distinct compile twins.`);
  }

  for (const twin of twins) {
    if (!isCompileFixture(twin) || path.posix.normalize(twin) !== twin) {
      throw new Error(`Control ${id}: invalid compile fixture ${twin}.`);
    }

    requireTracked(files, twin, `Control ${id} compile fixture`);
  }

  const deps = sorted(
    twins.flatMap((twin) => [twin, ...dependencyClosure(twin, graph)])
  );

  const ownerOf = (paths: readonly string[]) =>
    new Set(
      paths.flatMap((file) => {
        const owner = owners.get(file);

        return owner && owner !== "orchestrator" ? [owner] : [];
      })
    );

  const locationOwners = ownerOf(twins);

  const directSources = twins.flatMap((twin) =>
    (graph.get(twin) ?? []).filter(isSource)
  );

  const sourceOwners = ownerOf(
    directSources.length ? directSources : deps.filter(isSource)
  );

  const assigned = locationOwners.size ? locationOwners : sourceOwners;

  if (!assigned.size) {
    throw new Error(
      `Control ${id}: put compile twins in a lane's fixture directory or import a lane-owned source.`
    );
  }

  const [soleOwner] = assigned;

  const owner: Owner =
    assigned.size === 1 ? (soleOwner ?? "orchestrator") : "orchestrator";

  return { deps, owner };
};

const controlRows = (
  catalog: readonly OwnershipControl[],
  files: ReadonlySet<string>,
  testDeps: ReadonlyMap<string, readonly string[]>,
  graph: ReadonlyMap<string, readonly string[]>,
  owners: ReadonlyMap<string, Owner>
) => {
  const rows = new Map<
    string,
    {
      compile?: CompileGuard;
      owner: Owner;
      edits: readonly string[];
      guards: Control["guards"];
    }
  >();

  const deps = new Map<string, readonly string[]>();

  for (const { id, edits, guards, compile } of catalog) {
    if (rows.has(id)) {
      throw new Error(`Control ${id}: duplicate id in the control catalog.`);
    }

    if (compile) {
      const twin = compileDependencies(id, compile, files, graph, owners);
      rows.set(id, { compile, edits: [], guards: [], owner: twin.owner });
      deps.set(id, twin.deps);
      continue;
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
    deps.set(id, sorted([...targets, ...guardSources]));
  }

  return {
    deps,
    rows: Object.fromEntries(
      [...rows].toSorted(([a], [b]) => (a < b ? -1 : Number(a !== b)))
    ),
  };
};

// Group inputs with identical reverse dependencies to keep the index readable.
const reverseIndex = (dependencies: ReadonlyMap<string, readonly string[]>) => {
  const bySource = new Map<string, string[]>();

  for (const [dependent, sources] of dependencies) {
    for (const source of sources) {
      const group = bySource.get(source);

      if (group) {
        group.push(dependent);
      } else {
        bySource.set(source, [dependent]);
      }
    }
  }

  const groups = new Map<string, { sources: string[]; usedBy: string[] }>();

  for (const source of sorted(bySource.keys())) {
    const usedBy = sorted(bySource.get(source) ?? []);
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
  catalog: readonly OwnershipControl[]
) => {
  const files = new Set(sorted(paths));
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

  for (const file of [...files].filter(isChart)) {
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
      .filter((file) => !isExternalInput(file))
      .map((file): [string, Owner] => [
        file,
        charts.get(file)?.owner ?? fileOwner(file),
      ])
  );

  const reads = runtimeReads(
    [...files],
    [...charts.values()].map(({ sources }) => sources)
  );

  const indirect = runtimeDependencies(files, read);
  const { config, graph: generated } = packageDependencies(files, read);

  const imports = indexImports(
    [...files].filter((file) => isModule(file) || isCompileFixture(file)),
    read
  );

  // shortcut: local specifiers use explicit paths; use a resolver if the
  // package introduces aliases or extensionless imports.
  const graph = new Map<string, readonly string[]>(
    imports.entries().map(([file, targets]) => {
      const localImports = targets.map((target) => {
        const local =
          file === lintConfig && target.startsWith(`${packageDir}/`)
            ? target.slice(packageDir.length + 1)
            : target;

        return requireTracked(files, local, `${file} imports`);
      });

      return [
        file,
        sorted([
          ...localImports,
          ...[...(reads.get(file) ?? []), ...(indirect.get(file) ?? [])].filter(
            (target) => files.has(target) || generated.has(target)
          ),
        ]),
      ];
    })
  );

  for (const [file, inputs] of generated) {
    graph.set(file, inputs);
  }

  if (files.has(lintConfig)) {
    config.set(lintConfig, graph.get(lintConfig) ?? []);
  }

  const satellite = "test/dispatch-settlement.property.test.ts";
  const oracleChild = "test/blackbox/oracle-child.ts";
  const stages = [satellite];

  if (files.has(oracleChild)) {
    const inputs = [
      oracleChild,
      "src/index.ts",
      "test/blackbox/compare.ts",
      "test/blackbox/corpus.ts",
      "test/wire/revision.ts",
    ];

    config.set(
      "tools/oracle.ts",
      sorted(
        inputs.flatMap((input) => [
          requireTracked(files, input, "tools/oracle.ts"),
          ...dependencyClosure(input, graph),
        ])
      )
    );
    stages.push("tools/oracle.ts");
  }

  if (files.has("test/ci/run.ts") && files.has(satellite)) {
    config.set(
      "test/ci/run.ts",
      sorted(
        stages.flatMap((stage) => [
          stage,
          ...(config.get(stage) ?? dependencyClosure(stage, graph)),
        ])
      )
    );
  }

  const testDeps = new Map(
    files
      .values()
      .filter(isTest)
      .map((file) => {
        const deps = dependencyClosure(file, graph);

        // The checker reads cited test text without executing those tests.
        return [
          file,
          file === "test/statecharts-citations.test.ts"
            ? sorted([
                ...deps,
                ...[...charts.values()].flatMap(({ tests }) => tests),
              ])
            : deps,
        ];
      })
  );

  const { rows, deps } = controlRows(catalog, files, testDeps, graph, owners);

  return {
    chartTests: Object.fromEntries(
      [...charts].map(([file, { tests }]) => [file, tests])
    ),
    controls: rows,
    dependents: {
      charts: reverseIndex(
        new Map(
          [...charts].map(([file, { sources, tests }]) => [
            file,
            [...sources, ...tests],
          ])
        )
      ),
      config: reverseIndex(config),
      controls: reverseIndex(deps),
      tests: reverseIndex(testDeps),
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

export const getLiveOwnership = () => {
  const files = trackedPaths(root);

  const absolute = (file: string) =>
    path.join(root, rootInputs.includes(file) ? file : `${packageDir}/${file}`);

  for (const file of files) {
    if (!existsSync(absolute(file))) {
      throw new Error(
        `${file}: tracked but missing from the worktree. Stage its removal or restore it.`
      );
    }
  }

  return buildOwnership(
    files,
    (file) => readFileSync(absolute(file), "utf-8"),
    controls
  );
};

const main = () => {
  const args = process.argv.slice(2);

  if (args.length > 1 || (args.length === 1 && args[0] !== "--check")) {
    throw new Error("Usage: node tools/refactor/ownership.ts [--check]");
  }

  const generated = execFileSync(
    "bun",
    ["run", "oxfmt", `--stdin-filepath=${manifest}`],
    {
      cwd: root,
      encoding: "utf-8",
      input: JSON.stringify(getLiveOwnership(), null, 2),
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
