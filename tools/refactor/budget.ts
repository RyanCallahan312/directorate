import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { Schema } from "effect";
import type { Project } from "typescript/unstable/sync";

import {
  boundaryExportObservations,
  readLayout,
  RULES,
  scanTree,
  withArchitectureProject,
} from "../../packages/opencode-directorate/test/architecture-graph.ts";
import { lintGates, observeLintGates } from "./lint-gates.ts";
import { fileOwner } from "./ownership-rules.ts";
import type { Owner } from "./ownership-rules.ts";
import { observeSize, sizeGates, sourcePoint, unalias } from "./size.ts";

const packageDir = "packages/opencode-directorate";
const budgetFile = "refactor/budget.json";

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

const findingSchema = Schema.Struct({
  column: positive,
  file: Schema.String.check(
    Schema.isPattern(/^src\/(?:[\w.-]+\/)*[\w.-]+\.ts$/u)
  ),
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

      if (promised > committed) {
        failures.push(
          `${label}: budget increased from ${committed} (committed) to ${promised}`
        );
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

const git = (cwd: string, args: readonly string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  });

export const readCommittedBudget = (worktree: string, reference: string) => {
  const commit = git(worktree, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${reference}^{commit}`,
  ]).trim();

  return parseBudget(git(worktree, ["show", `${commit}:${budgetFile}`]));
};

const lint = (
  worktree: string,
  files: ReadonlySet<string>
): GuardObservations => {
  const rows = observeLintGates(worktree);
  const listed = new Set<string>();
  const observations: Observation[] = [];

  for (const row of rows) {
    if (listed.has(row.file) || !files.has(row.file)) {
      throw new Error(`Unexpected lint guard coverage: ${row.file}`);
    }

    listed.add(row.file);

    for (const finding of row.findings) {
      observations.push({ ...finding, file: row.file });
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

export const observeProjectBudget = (
  project: Project,
  packageRoot: string,
  graph: ReturnType<typeof scanTree>,
  observeGuards: ProjectGuards
): readonly GuardObservations[] => {
  const files = graph.map((module) => `src/${module.path}`);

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
  worktree: string,
  observeGuards: ProjectGuards
) => {
  const packageRoot = path.join(worktree, packageDir);
  const graph = scanTree(path.join(packageRoot, "src"));
  const files = new Set(graph.map((module) => `src/${module.path}`));

  if (files.size === 0) {
    throw new Error("No sources to measure");
  }

  for (const file of files) {
    fileOwner(file);
  }

  const lintReport = lint(worktree, files);

  const compilerReports = withArchitectureProject(packageRoot, (project) =>
    observeProjectBudget(project, packageRoot, graph, observeGuards)
  );

  for (const { observations } of compilerReports) {
    for (const { file } of observations) {
      if (!files.has(file)) {
        throw new Error(
          `Compiler guard reported a file outside the source inventory: ${file}`
        );
      }
    }
  }

  return aggregateBudget([lintReport, ...compilerReports]);
};

interface BudgetRun {
  readonly against?: string;
  readonly mode: "check" | "write" | "init";
  readonly worktree: string;
}

/** An independent caller must supply the authority; never default to the candidate's HEAD. */
export const runBudget = (
  { mode, against, worktree }: BudgetRun,
  observeGuards: ProjectGuards
) => {
  const destination = path.join(worktree, budgetFile);

  if (mode === "init") {
    const tracked = git(worktree, ["ls-tree", "HEAD", "--", budgetFile]);

    if (against !== undefined || existsSync(destination) || tracked !== "") {
      throw new Error("Budget initialization requires a tree without a budget");
    }

    const { counts } = measureBudget(worktree, observeGuards);

    writeFileSync(destination, `${JSON.stringify(counts, null, 2)}\n`, {
      flag: "wx",
    });

    return;
  }

  if (!against) {
    throw new Error(
      "Budget verification requires an authoritative committed ref (--against or SEM_BUDGET_BASE)"
    );
  }

  const committed = readCommittedBudget(worktree, against);
  const candidate = parseBudget(readFileSync(destination, "utf-8"));
  const actual = measureBudget(worktree, observeGuards);
  const problems = compareBudget(actual, candidate, committed);

  if (problems.length > 0) {
    throw new Error(problems.join("\n"));
  }

  if (mode === "write") {
    writeFileSync(destination, `${JSON.stringify(actual.counts, null, 2)}\n`);
  }
};
