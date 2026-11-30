import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { Schema } from "effect";
import type { Project } from "typescript/unstable/sync";

import {
  boundaryExportObservations,
  readLayout,
  RULES,
  scanTree,
  withArchitectureProject,
} from "../../packages/opencode-directorate/test/architecture-graph.ts";
import { observePackageArchitecture } from "../../packages/opencode-directorate/test/architecture-semantic.ts";
import { budgetFile, git, readBudgetHistory } from "./budget-history.ts";
import { observeTypedRawTime } from "./lint-gates-typed.ts";
import { lintGates, observeLintGates } from "./lint-gates.ts";
import type { LintObservation } from "./lint-gates.ts";
import { fileOwner } from "./ownership-rules.ts";
import type { Owner } from "./ownership-rules.ts";
import { observeSize, sizeGates, sourcePoint, unalias } from "./size.ts";

const packageDir = "packages/opencode-directorate";

// Integration pins the final foundation seed after admitting all guard updates.
const foundationSeed: string | undefined = undefined;

const gateSchema = Schema.Literals([
  "G1",
  "G2",
  "G3",
  "G4",
  "G5",
  "G6",
  "G7",
  "G8",
  ...sizeGates,
]);

export const gates = gateSchema.literals;

type Gate = typeof gateSchema.Type;

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const ownerCounts = {
  "W1-a": count,
  "W1-b": count,
  "W1-c": count,
  "W1-d": count,
  "W1-e": count,
  "W1-f": count,
  "W1-g": count,
  "W2-a": count,
  "W2-b": count,
  "W2-c": count,
  "W2-d": count,
  "W2-e": count,
  "W3-a": count,
  "W3-b": count,
  orchestrator: count,
} satisfies Record<Owner, typeof count>;

const owners = Object.keys(ownerCounts).filter((owner): owner is Owner =>
  Object.hasOwn(ownerCounts, owner)
);

const budgetSchema = Schema.Record(gateSchema, Schema.Struct(ownerCounts));

export type Budget = typeof budgetSchema.Type;

const decodeBudgetJSON = Schema.decodeUnknownSync(
  Schema.fromJsonString(budgetSchema)
);

const decodeBudgetObject = Schema.decodeUnknownSync(budgetSchema);

export const parseBudget = (json: string) =>
  decodeBudgetJSON(json, { onExcessProperty: "error" });

const positive = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

const sourcePath = /^src\/(?:[\w.-]+\/)*[\w.-]+\.(?:[cm]?ts|tsx)$/u;

const findingSchema = Schema.Struct({
  column: positive,
  file: Schema.String.check(Schema.isPattern(sourcePath)),
  gate: gateSchema,
  line: positive,
  message: Schema.NonEmptyString,
});

const providerSchema = Schema.Struct({
  gates: Schema.NonEmptyArray(gateSchema),
  observations: Schema.Array(findingSchema),
});

const decodeProviders = Schema.decodeUnknownSync(Schema.Array(providerSchema));

export type Observation = typeof findingSchema.Type;

export type GuardObservations = typeof providerSchema.Type;

export type ProjectGuards = (
  project: Project,
  packageRoot: string,
  files: readonly string[]
) => GuardObservations;

/** Validate completeness before counting; a provider must explicitly attest its zero-count gates. */
export const aggregateBudget = (reports: readonly GuardObservations[]) => {
  const providers = decodeProviders(reports, { onExcessProperty: "error" });
  const covered = new Set<Gate>();
  const sites: { owner: Owner; observation: Observation }[] = [];

  for (const report of providers) {
    for (const gate of report.gates) {
      if (covered.has(gate)) {
        throw new Error(`Duplicate provider for ${gate}`);
      }

      covered.add(gate);
    }

    for (const observation of report.observations) {
      if (!report.gates.includes(observation.gate)) {
        throw new Error(
          `Provider did not declare ${observation.gate} (${observation.file})`
        );
      }

      sites.push({ observation, owner: fileOwner(observation.file) });
    }
  }

  const absent = gates.filter((gate) => !covered.has(gate));

  if (absent.length > 0) {
    throw new Error(`Missing guard provider: ${absent.join(", ")}`);
  }

  const tally = new Map(gates.map((gate) => [gate, new Map<Owner, number>()]));

  for (const { observation, owner } of sites) {
    const row = tally.get(observation.gate);

    row?.set(owner, (row.get(owner) ?? 0) + 1);
  }

  const counts = decodeBudgetObject(
    Object.fromEntries(
      gates.map((gate) => [
        gate,
        Object.fromEntries(
          owners.map((owner) => [owner, tally.get(gate)?.get(owner) ?? 0])
        ),
      ])
    )
  );

  return { counts, sites };
};

const promisedIncrease = (
  gate: Gate,
  owner: Owner,
  promised: number,
  committed: number
) =>
  promised > committed
    ? `${gate} ${owner}: budget increased from ${committed} (committed) to ${promised}`
    : undefined;

const budgetIncreases = (candidate: Budget, committed: Budget) =>
  gates.flatMap((gate) =>
    owners.flatMap((owner) => {
      const increase = promisedIncrease(
        gate,
        owner,
        candidate[gate][owner],
        committed[gate][owner]
      );

      return increase === undefined ? [] : [increase];
    })
  );

export const compareBudget = (
  actual: ReturnType<typeof aggregateBudget>,
  candidate: Budget,
  authoritative: Budget
) => {
  const failures: string[] = [];

  for (const gate of gates) {
    for (const owner of owners) {
      const promised = candidate[gate][owner];
      const committed = authoritative[gate][owner];
      const observed = actual.counts[gate][owner];
      const allowance = Math.min(promised, committed);
      const label = `${gate} ${owner}`;

      const increase = promisedIncrease(gate, owner, promised, committed);

      if (increase !== undefined) {
        failures.push(increase);
      }

      if (observed > allowance) {
        failures.push(`${label}: ${observed} observations exceed ${allowance}`);

        for (const { observation, owner: attributable } of actual.sites) {
          if (attributable === owner && observation.gate === gate) {
            const { file, line, column, message } = observation;
            failures.push(`  ${file}:${line}:${column}: ${message}`);
          }
        }
      }
    }
  }

  return failures;
};

export const verifyBudgetPromises = (
  worktree: string,
  seed: string,
  against?: string
) => {
  const { committed, staged } = readBudgetHistory(worktree, seed, against, {
    increases: budgetIncreases,
    parse: parseBudget,
  });

  const authoritative = decodeBudgetObject(
    Object.fromEntries(
      gates.map((gate) => [
        gate,
        Object.fromEntries(
          owners.map((owner) => [
            owner,
            Math.min(...committed.map((budget) => budget[gate][owner])),
          ])
        ),
      ])
    )
  );

  const candidate = parseBudget(
    readFileSync(path.join(worktree, budgetFile), "utf-8")
  );

  for (const [location, promise] of [
    ["staged", staged],
    ["worktree", candidate],
  ] as const) {
    const increases = budgetIncreases(promise, authoritative);

    if (increases.length > 0) {
      throw new Error(
        `${location} budget exceeds committed limits:\n${increases.join("\n")}`
      );
    }
  }

  return { authoritative, candidate };
};

const lint = (
  rows: readonly LintObservation[],
  files: ReadonlySet<string>
): GuardObservations => {
  const listed = new Set<string>();
  const observations: Observation[] = [];

  for (const row of rows) {
    if (listed.has(row.file) || !files.has(row.file)) {
      throw new Error(`Unexpected lint guard coverage: ${row.file}`);
    }

    listed.add(row.file);

    for (const { column, gate, line, message } of row.findings) {
      observations.push({ column, file: row.file, gate, line, message });
    }

    for (const gate of lintGates) {
      if (
        row.counts[gate] !==
        row.findings.filter((finding) => finding.gate === gate).length
      ) {
        throw new Error(
          `${row.file}: ${gate} lint count is not backed by findings`
        );
      }
    }
  }

  if (listed.size !== files.size) {
    throw new Error(
      `Lint guard did not inspect ${[...files].filter((file) => !listed.has(file)).join(", ")}`
    );
  }

  return { gates: lintGates, observations };
};

const exportSites = (
  project: Project,
  packageRoot: string,
  graph: ReturnType<typeof scanTree>
) => {
  const srcRoot = path.join(packageRoot, "src");
  const { checker, program } = project;

  const primitives = readLayout(packageRoot).flatMap(({ slice, files }) =>
    [...files.keys()].flatMap((file) =>
      file.endsWith("*") ? [path.posix.join(slice, file.slice(0, -1))] : []
    )
  );

  return boundaryExportObservations(project, srcRoot, graph, {
    ...RULES,
    primitives,
  }).map((observation) => {
    for (const boundary of observation.boundaries) {
      const file = program.getSourceFile(path.join(srcRoot, boundary));
      const module = file && checker.getSymbolAtLocation(file);

      const exported =
        module && checker.getMemberInModuleExports(module, observation.name);

      const symbol = unalias(project, exported);
      const declaredAt = path.join(packageRoot, observation.file);

      const all = [
        ...(symbol?.declarations ?? []),
        ...(exported?.declarations ?? []),
      ];

      const node = all
        .map((handle) => handle.resolve(project))
        .find((site) => site?.getSourceFile().fileName === declaredAt);

      if (node) {
        return {
          ...sourcePoint(node.getSourceFile(), node),
          file: observation.file,
          gate: observation.gate,
          message: `${observation.name} collides with a distinct boundary export (exposed by ${observation.boundaries.join(", ")})`,
        };
      }
    }

    throw new Error(
      `${observation.file}: could not locate ${observation.name} export`
    );
  });
};

export const verifyProjectSources = (
  project: Project,
  packageRoot: string,
  actual: readonly string[]
) => {
  const expected = new Set(actual);

  const typed = new Set(
    project.program
      .getSourceFileNames()
      .map((file) => path.relative(packageRoot, file).split(path.sep).join("/"))
      .filter((file) => sourcePath.test(file))
  );

  const missing = actual.filter((file) => !typed.has(file));
  const unexpected = [...typed].filter((file) => !expected.has(file));

  if (missing.length > 0 || unexpected.length > 0) {
    throw new Error(
      [
        "TS7 project source inventory differs from the production tree:",
        ...missing.map((file) => `  ${file}: missing from the project`),
        ...unexpected.map((file) => `  ${file}: missing from the tree`),
      ].join("\n")
    );
  }
};

export const observeProjectBudget = (
  project: Project,
  packageRoot: string,
  graph: ReturnType<typeof scanTree>,
  observeGuards: ProjectGuards
): readonly GuardObservations[] => {
  const files = graph.map((module) => `src/${module.path}`);

  verifyProjectSources(project, packageRoot, files);

  return [
    {
      gates: sizeGates,
      observations: observeSize(project, packageRoot, files),
    },
    { gates: ["G8"], observations: exportSites(project, packageRoot, graph) },
    observeGuards(project, packageRoot, files),
  ];
};

export const measureBudget = (
  directory: string,
  observeGuards: ProjectGuards
) => {
  const worktree = path.resolve(directory);
  const packageRoot = path.join(worktree, packageDir);
  const graph = scanTree(path.join(packageRoot, "src"));
  const files = new Set(graph.map((module) => `src/${module.path}`));

  if (files.size === 0) {
    throw new Error("No sources to measure");
  }

  for (const file of files) {
    fileOwner(file);
  }

  execFileSync(
    "bun",
    ["run", "--silent", "oxfmt", "--check", `${packageDir}/src`],
    {
      cwd: worktree,
      stdio: ["ignore", "pipe", "pipe"],
    }
  );

  const syntax = observeLintGates(worktree);

  const reports = withArchitectureProject(packageRoot, (project) => {
    const compilerReports = observeProjectBudget(
      project,
      packageRoot,
      graph,
      observeGuards
    );

    return [
      lint(observeTypedRawTime(project, syntax, worktree), files),
      ...compilerReports,
    ];
  });

  for (const { observations } of reports) {
    for (const { file } of observations) {
      if (!files.has(file)) {
        throw new Error(
          `Guard reported a file outside the source inventory: ${file}`
        );
      }
    }
  }

  return aggregateBudget(reports);
};

interface BudgetRun {
  readonly against?: string | undefined;
  readonly mode: "check" | "write" | "init";
  readonly seed?: string | undefined;
  readonly worktree: string;
}

export const runBudget = (
  { mode, against, seed, worktree }: BudgetRun,
  observeGuards: ProjectGuards
) => {
  const destination = path.join(worktree, budgetFile);

  if (mode === "init") {
    const tracked = git(worktree, ["ls-tree", "HEAD", "--", budgetFile]);

    if (
      foundationSeed !== undefined ||
      seed !== undefined ||
      against !== undefined ||
      existsSync(destination) ||
      tracked !== ""
    ) {
      throw new Error("Budget initialization requires a tree without a budget");
    }

    const { counts } = measureBudget(worktree, observeGuards);

    writeFileSync(destination, `${JSON.stringify(counts, null, 2)}\n`, {
      flag: "wx",
    });

    return;
  }

  const anchor = seed ?? foundationSeed;

  if (!anchor) {
    throw new Error(
      "No foundation budget seed pinned yet; supply the trusted full seed SHA with --seed"
    );
  }

  const { authoritative, candidate } = verifyBudgetPromises(
    worktree,
    anchor,
    against
  );

  const actual = measureBudget(worktree, observeGuards);
  const problems = compareBudget(actual, candidate, authoritative);

  if (problems.length > 0) {
    throw new Error(problems.join("\n"));
  }

  if (mode === "write") {
    writeFileSync(destination, `${JSON.stringify(actual.counts, null, 2)}\n`);
  }
};

const denied = <
  T extends { allowed: boolean; column: number; file: string; line: number },
>(
  gate: Gate,
  rows: readonly T[],
  message: (row: T) => string
) =>
  rows.flatMap((row) =>
    row.allowed
      ? []
      : [
          {
            column: row.column,
            file: `src/${row.file}`,
            gate,
            line: row.line,
            message: message(row),
          },
        ]
  );

export const observeTypeGuards: ProjectGuards = (project, packageRoot) => {
  const { askCycles, asks, sealWrites, snapshots } = observePackageArchitecture(
    project,
    packageRoot
  );

  if (askCycles.length > 0) {
    throw new Error(
      `G5 declared ask DAG contains a cycle: ${askCycles.map((cycle) => cycle.join(" -> ")).join("; ")}`
    );
  }

  return {
    gates: ["G3", "G4", "G5"],
    observations: [
      ...denied(
        "G3",
        snapshots,
        ({ snapshotOwners }) =>
          `snapshot read outside its owning machine directory (${snapshotOwners.join(", ") || "unresolved owner"})`
      ),
      ...denied(
        "G4",
        sealWrites,
        ({ operation }) => `${operation} outside its owning modules`
      ),
      ...denied(
        "G5",
        asks,
        ({ caller, destination, mode, operation, wire }) =>
          `${caller} -> ${destination} ${mode} via ${operation}${wire ? ` (${wire})` : ""} is not in the ask DAG`
      ),
    ],
  };
};

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      against: { type: "string" },
      check: { type: "boolean" },
      init: { type: "boolean" },
      seed: { type: "string" },
      worktree: { type: "string" },
      write: { type: "boolean" },
    },
  });

  if ([values.check, values.init, values.write].filter(Boolean).length > 1) {
    throw new Error("Choose at most one of --init, --check, and --write");
  }

  if (
    foundationSeed !== undefined &&
    values.seed !== undefined &&
    values.seed !== foundationSeed
  ) {
    throw new Error("Cannot override the pinned foundation budget seed");
  }

  let mode: BudgetRun["mode"] = "check";

  if (values.init) {
    mode = "init";
  } else if (values.write) {
    mode = "write";
  }

  const worktree = path.resolve(
    values.worktree ?? fileURLToPath(new URL("../..", import.meta.url))
  );

  runBudget(
    { against: values.against, mode, seed: values.seed, worktree },
    observeTypeGuards
  );
}
