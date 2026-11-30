import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { SyntaxKind } from "typescript/unstable/ast";
import type { Node, SourceFile } from "typescript/unstable/ast";
import * as ast from "typescript/unstable/ast/is";
import { API, SymbolFlags } from "typescript/unstable/sync";
import type { Project } from "typescript/unstable/sync";

import { parseBudget } from "../../packages/opencode-directorate/tools/budget-schema.ts";
import { budgetFile, git } from "./budget-history.ts";
import { foundationSeed } from "./foundation-seed.ts";
import { gitText, resolveSemBase, withPinnedTree } from "./pinned.ts";

export const repo = fileURLToPath(new URL("../../", import.meta.url));
export const packagePath = "packages/opencode-directorate";
export const outputPath = "refactor/baseline.json";

const ownershipRevision = "4899ca77c4e52fa15a90a7305c2b8cda48778158";
const scoresPath = "refactor/exam/scores.json";

const slices = [
  "agents",
  "dispatch",
  "ledger",
  "package",
  "platform",
  "records",
  "report",
  "review",
  "seal",
  "settings",
  "ship",
];

interface Grade {
  earned: number;
  possible: number;
}

interface HistoricalRules {
  primitives: readonly string[];
  bands: ReadonlyMap<string, number>;
}

interface HistoricalArchitecture {
  RULES: HistoricalRules;
  placementOf: (
    rules: HistoricalRules,
    local: string
  ) => {
    kind: string;
    primitive: boolean;
    slice?: string;
  };
}

interface Finding {
  at: string;
  evidence: string;
  details?: {
    callee?: string;
    sealMethod?: string;
    references?: readonly { nestedFunction?: boolean }[];
    states?: readonly { at: string }[];
    syntaxScope?: string | { at: string };
  };
}

interface MechanicalFile {
  path: string;
  sha256: string;
  comments: readonly {
    at: string;
    body: string;
    kind: "line" | "block" | "jsdoc";
    offsets: readonly [number, number];
  }[];
  findings: Readonly<Record<string, readonly Finding[]>>;
  metrics: {
    commentBlocks: number;
    commentLines: number;
    largestFunctionNonBlankLines: number;
    lines: number;
  };
}

export interface Artifacts {
  mechanical: {
    baseline: string;
    files: readonly MechanicalFile[];
    version: number;
  };
  ledger: {
    baseline: string;
    rows: readonly {
      path: string;
      line: number;
      column: number;
      endLine: number;
      text: string;
    }[];
  };
  ownership: { owners: Readonly<Record<string, string>> };
  scores: Readonly<Record<string, Grade>>;
}

const eol = /\r\n|[\n\r\u2028\u2029]/u;
const auditPrefix = `${packagePath}/`;

const isSourceTs = (file: string) =>
  file.startsWith("src/") && file.endsWith(".ts");

const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");

const position = (source: string, offset: number) => {
  const lines = source.slice(0, offset).split(eol);

  return `${lines.length}:${(lines.at(-1)?.length ?? 0) + 1}`;
};

const ledgerKey = (file: string, start: string, endLine: number) =>
  `${file}:${start}-${endLine}`;

const byRange = (rows: Artifacts["ledger"]["rows"]) => {
  const entries = new Map<string, string>();

  for (const row of rows) {
    const key = ledgerKey(row.path, `${row.line}:${row.column}`, row.endLine);

    if (entries.has(key)) {
      throw new Error(`Ledger has a duplicate comment block at ${key}`);
    }

    entries.set(key, row.text);
  }

  return entries;
};

const reconcileComments = (
  file: MechanicalFile,
  source: string,
  ledger: Map<string, string>
) => {
  const commentLines = new Set<number>();
  let normalizedBodies = 0;

  for (const {
    at,
    body,
    kind,
    offsets: [start, end],
  } of file.comments) {
    const from = position(source, start);
    const to = position(source, end);

    if (
      start < 0 ||
      end <= start ||
      end > source.length ||
      at !== `${from}-${to}` ||
      body !== source.slice(start, end)
    ) {
      throw new Error(
        `${file.path}:${at}: detector comment range/body does not match the source`
      );
    }

    const firstLine = Number(from.split(":")[0]);
    const lastLine = Number(position(source, end - 1).split(":")[0]);
    const key = ledgerKey(file.path, from, lastLine);
    const ledgerBody = body.replaceAll("\r\n", "\n");

    const normalized =
      kind === "line"
        ? ledgerBody.replaceAll(/\n[\t ]+(?=\/\/)/gu, "\n")
        : ledgerBody;

    if (ledger.get(key) !== normalized) {
      throw new Error(`${key}: missing ledger block or different comment body`);
    }

    ledger.delete(key);
    normalizedBodies += Number(normalized !== body);

    for (let line = firstLine; line <= lastLine; line += 1) {
      commentLines.add(line);
    }
  }

  if (
    file.metrics.commentBlocks !== file.comments.length ||
    file.metrics.commentLines !== commentLines.size
  ) {
    throw new Error(
      `${file.path}: detector comment totals do not match its ranges`
    );
  }

  let heuristicOnly = 0;
  let parsedOnly = 0;

  for (const [index, line] of source.split(eol).entries()) {
    const prefix = /^\s*(?:\/[/*]|\*)/u.test(line);
    const parsed = commentLines.has(index + 1);

    heuristicOnly += Number(prefix && !parsed);
    parsedOnly += Number(parsed && !prefix);
  }

  return {
    blocks: file.comments.length,
    heuristicOnly,
    lines: commentLines.size,
    normalizedBodies,
    parsedOnly,
  };
};

const measures = () => ({
  G1: {
    blocks: 0,
    heuristicOnly: 0,
    lines: 0,
    normalizedBodies: 0,
    parsedOnly: 0,
  },
  G2: { outsideTargetProperties: 0, reviewedStateTargets: 0 },
  G3: { namedAccessCandidates: 0, violations: null },
  G4: { resolvedSealCalls: 0, unownedCalls: 0 },
  G5: { capabilityCandidates: 0, resolvedLocalCandidates: 0, violations: null },
  G6: {
    constructorSites: 0,
    moduleScopeSites: 0,
    nestedReferenceSites: 0,
    violations: null,
  },
  G7: { constants: 0, finiteFields: 0, numberParameters: 0 },
  G8: { distinctCollisionSites: 0, duplicateExportSites: 0 },
  L1: { largestLines: 0, over400: 0 },
  L2: { largestNonBlankLines: 0, over60: 0 },
  L3: { inlineMachines: 0, inlineRootStates: 0 },
  L4: {
    callableOver12: 0,
    largestCallable: 0,
    largestPublicMembers: 0,
    publicMembersOver12: 0,
    services: 0,
    violations: null,
  },
  lines: 0,
  modules: 0,
});

type Measures = ReturnType<typeof measures>;

const sealCallers = new Map([
  ["withContainment", ["seal/capture.ts", "seal/coverage.ts"]],
  ["withCustody", ["workflow/review/custody.ts"]],
  ["withDispatches", ["feature/dispatch/settlement.ts"]],
  ["withProtocol", ["feature/report/directive.ts"]],
  ["withShip", ["workflow/review/ship-link.ts"]],
  ["withWindow", ["workflow/review/window.ts"]],
]);

const timeName = /^(?:now|until|deadline|\w+(?:At|Ms))$/u;

const reviewRoutes = new Set([
  "feature/dispatch/settlement.ts",
  "workflow/review/bureau.ts",
  "workflow/ship/actor.ts",
]);

const meteredFindings = (m: Measures, file: MechanicalFile, local: string) => {
  const a3 = file.findings.A3?.length ?? 0;

  m.G2.outsideTargetProperties += a3;

  if (reviewRoutes.has(local)) {
    m.G2.reviewedStateTargets += a3;
  }

  for (const { evidence } of file.findings.A4 ?? []) {
    const field = /^(?<field>\w+): Schema\.Finite$/u.exec(evidence)?.groups
      ?.field;

    m.G7.finiteFields += Number(field !== undefined && timeName.test(field));
  }

  for (const { details } of file.findings.A5 ?? []) {
    m.G6.constructorSites += 1;
    m.G6.moduleScopeSites += Number(details?.syntaxScope === "module");
    m.G6.nestedReferenceSites += Number(
      (details?.references ?? []).some(({ nestedFunction }) => nestedFunction)
    );
  }

  for (const { details, evidence } of file.findings.A6 ?? []) {
    m.L2.over60 += Number(evidence.startsWith("L2:"));

    if (evidence.startsWith("L3:")) {
      m.L3.inlineMachines += 1;
      m.L3.inlineRootStates += details?.states?.length ?? 0;
    }
  }
};

const capabilityFindings = (
  m: Measures,
  file: MechanicalFile,
  local: string
) => {
  for (const { details, evidence, at } of file.findings.A13 ?? []) {
    if (details?.sealMethod) {
      if (!evidence.startsWith("call: ")) {
        continue;
      }

      const method = evidence.match(/\bwith[A-Z]\w*\b/u)?.[0] ?? "";
      const callers = sealCallers.get(method);

      if (!callers) {
        throw new Error(
          `${file.path}:${at}: no documented field-group owner for ${evidence}`
        );
      }

      m.G4.resolvedSealCalls += 1;
      m.G4.unownedCalls += Number(!callers.includes(local));
    } else {
      m.G5.capabilityCandidates += 1;
      m.G5.resolvedLocalCandidates += Number(Boolean(details?.callee));
    }
  }
};

interface ExportSite {
  id: number;
  owner: string;
  path: string;
}

const independentDefaults = new Set(["gui.ts", "index.ts", "tui.ts"]);

const boundaryExports = (
  project: Project,
  file: SourceFile,
  local: string,
  owner: string,
  exports: Map<string, ExportSite[]>,
  placement: ReturnType<HistoricalArchitecture["placementOf"]>
) => {
  if (
    !(
      placement.primitive ||
      placement.kind === "entry" ||
      placement.kind === "root"
    )
  ) {
    return;
  }

  const { checker } = project;
  const module = checker.getSymbolAtLocation(file);

  if (!module) {
    throw new Error(`${local}: missing TypeScript module symbol for G8`);
  }

  for (const symbol of checker.getExportsOfModule(module)) {
    if (
      symbol.name === "make" ||
      symbol.name === "layer" ||
      (symbol.name === "default" && independentDefaults.has(local))
    ) {
      continue;
    }

    const declaration =
      symbol.flags === SymbolFlags.Alias
        ? checker.getAliasedSymbol(symbol)
        : symbol;

    if (declaration.declarations.length === 0) {
      throw new Error(`${local}: cannot resolve export ${symbol.name}`);
    }

    const sites = exports.get(symbol.name) ?? [];

    sites.push({ id: declaration.id, owner, path: local });
    exports.set(symbol.name, sites);
  }
};

const sizeService = (m: Measures, project: Project, node: Node) => {
  if (!ast.isClassDeclaration(node)) {
    return;
  }

  for (const clause of node.heritageClauses ?? []) {
    for (const base of clause.types) {
      let expr = base.expression;

      while (
        ast.isCallExpression(expr) &&
        expr.expression.getText() !== "Context.Service"
      ) {
        expr = expr.expression;
      }

      if (!ast.isCallExpression(expr)) {
        continue;
      }

      const service = expr.typeArguments?.[1];
      const { checker, program } = project;
      const type = service && checker.getTypeAtLocation(service);

      if (!type || type.isErrorType()) {
        throw new Error(
          `${node.getSourceFile().fileName}: unresolved Context.Service ${node.name?.text}`
        );
      }

      const props = checker.getPropertiesOfType(type).filter((symbol) =>
        symbol.declarations.some((declaration) => {
          const file = declaration.resolve()?.getSourceFile();

          return file && !program.isSourceFileDefaultLibrary(file);
        })
      );

      const callable = props.filter((symbol) => {
        const member = checker.getTypeOfSymbol(symbol);

        // TypeScript's SignatureKind.Call is 0; the enum is not exported by the sync API.
        return member && checker.getSignaturesOfType(member, 0).length > 0;
      }).length;

      m.L4.services += 1;
      m.L4.callableOver12 += Number(callable > 12);
      m.L4.largestCallable = Math.max(m.L4.largestCallable, callable);
      m.L4.largestPublicMembers = Math.max(
        m.L4.largestPublicMembers,
        props.length
      );
      m.L4.publicMembersOver12 += Number(props.length > 12);
    }
  }
};

const snapshotKeys = new Set(["context", "getSnapshot", "matches", "value"]);

const keyText = (node: Node | undefined) =>
  node && (ast.isIdentifier(node) || ast.isStringLiteral(node))
    ? node.text
    : "";

const hasNumber = (node: Node): boolean =>
  node.kind === SyntaxKind.NumberKeyword ||
  (ast.isUnionTypeNode(node) && node.types.some(hasNumber));

const accessedKey = (node: Node) => {
  if (ast.isPropertyAccessExpression(node)) {
    return node.name.text;
  }

  if (ast.isBindingElement(node) && ast.isObjectBindingPattern(node.parent)) {
    return keyText(node.propertyName ?? node.name);
  }

  return ast.isElementAccessExpression(node) &&
    ast.isStringLiteral(node.argumentExpression)
    ? node.argumentExpression.text
    : "";
};

const typedSyntax = (m: Measures, project: Project, node: Node): void => {
  m.G3.namedAccessCandidates += Number(snapshotKeys.has(accessedKey(node)));

  if (
    ast.isParameterDeclaration(node) &&
    node.type &&
    timeName.test(keyText(node.name)) &&
    hasNumber(node.type)
  ) {
    m.G7.numberParameters += 1;
  }

  if (
    ast.isVariableDeclaration(node) &&
    keyText(node.name).endsWith("_MS") &&
    ast.isVariableDeclarationList(node.parent) &&
    /^const\b/u.test(node.parent.getText())
  ) {
    m.G7.constants += 1;
  }

  sizeService(m, project, node);
  node.forEachChild((child) => typedSyntax(m, project, child));
};

const coverage = (
  label: string,
  paths: readonly string[],
  expected: readonly string[]
) => {
  const seen = new Set(paths);
  const wanted = new Set(expected);
  const missing = expected.filter((file) => !seen.has(file));
  const extra = paths.filter((file) => !wanted.has(file));

  if (seen.size !== paths.length || missing.length || extra.length) {
    throw new Error(
      `${label}: inventory mismatch (duplicates: ${paths.length - seen.size}; missing: ${missing.join(", ") || "none"}; extra: ${extra.join(", ") || "none"})`
    );
  }
};

const sourceOwner = (
  owners: Artifacts["ownership"]["owners"],
  file: MechanicalFile
) => {
  const owner = owners[file.path.slice(auditPrefix.length)];

  if (!owner || !/^(?:orchestrator|W1-[a-g]|W2-[a-e]|W3-[ab])$/u.test(owner)) {
    throw new Error(`${file.path}: no valid lane in ownership.json`);
  }

  return owner;
};

const numericMetrics = [
  "G1",
  "G2",
  "G3",
  "G4",
  "G5",
  "G6",
  "G7",
  "G8",
  "L1",
  "L2",
  "L3",
  "L4",
] as const;

const rootExamScopes = new Map([
  ["exclusions.ts", "seal"],
  ["gui.ts", "settings"],
  ["index.ts", "package"],
  ["rpc.ts", "settings"],
  ["tui.ts", "settings"],
]);

const aggregate = (totals: Measures, unit: Measures) => {
  for (const key of numericMetrics) {
    const measure: Readonly<Record<string, number | null>> = totals[key];
    const row: Readonly<Record<string, number | null>> = unit[key];

    for (const [field, n] of Object.entries(row)) {
      const before = measure[field];

      if (n !== null && before !== null && before !== undefined) {
        Object.assign(measure, {
          [field]: field.startsWith("largest")
            ? Math.max(before, n)
            : before + n,
        });
      }
    }
  }

  totals.lines += unit.lines;
  totals.modules += unit.modules;
};

const collisionRows = (
  exports: ReadonlyMap<string, ExportSite[]>,
  units: ReadonlyMap<string, Measures>
) =>
  [...exports]
    .toSorted(([a], [b]) => a.localeCompare(b, "en"))
    .flatMap(([name, sites]) => {
      if (sites.length < 2) {
        return [];
      }

      const distinctDeclarations = new Set(sites.map(({ id }) => id)).size;

      for (const { owner } of sites) {
        const unit = units.get(owner);

        if (unit) {
          unit.G8.duplicateExportSites += 1;
          unit.G8.distinctCollisionSites += Number(distinctDeclarations > 1);
        }
      }

      return [
        {
          distinctDeclarations,
          exports: sites.map(({ path: file }) => file).toSorted(),
          name,
        },
      ];
    });

const measureProject = (
  project: Project,
  root: string,
  artifacts: Artifacts,
  layout: HistoricalArchitecture
) => {
  const units = new Map(
    Object.values(artifacts.ownership.owners)
      .toSorted()
      .map((owner) => [owner, measures()])
  );

  const ledger = byRange(artifacts.ledger.rows);
  const exports = new Map<string, ExportSite[]>();
  const exams = new Map<string, Set<string>>();

  for (const file of [...artifacts.mechanical.files].toSorted((a, b) =>
    a.path.localeCompare(b.path, "en")
  )) {
    const owner = sourceOwner(artifacts.ownership.owners, file);
    const local = file.path.slice(`${auditPrefix}src/`.length);
    const unit = units.get(owner);
    const source = project.program.getSourceFile(path.join(root, file.path));

    if (!source || !unit || digest(source.text) !== file.sha256) {
      throw new Error(
        `${file.path}: source is absent or its SHA-256 does not match mechanical.json`
      );
    }

    const lines = source.text.split(eol);
    const lineCount = lines.length - Number(lines.at(-1) === "");

    if (lineCount !== file.metrics.lines) {
      throw new Error(
        `${file.path}: physical line count disagrees with mechanical.json`
      );
    }

    const comments = reconcileComments(file, source.text, ledger);

    unit.G1.blocks += comments.blocks;
    unit.G1.lines += comments.lines;
    unit.G1.heuristicOnly += comments.heuristicOnly;
    unit.G1.normalizedBodies += comments.normalizedBodies;
    unit.G1.parsedOnly += comments.parsedOnly;
    unit.L1.largestLines = Math.max(unit.L1.largestLines, lineCount);
    unit.L1.over400 += Number(lineCount > 400);
    unit.L2.largestNonBlankLines = Math.max(
      unit.L2.largestNonBlankLines,
      file.metrics.largestFunctionNonBlankLines
    );
    unit.lines += lineCount;
    unit.modules += 1;

    meteredFindings(unit, file, local);
    capabilityFindings(unit, file, local);
    typedSyntax(unit, project, source);

    const placement = layout.placementOf(layout.RULES, local);

    const scope = placement.slice
      ? path.posix.basename(placement.slice)
      : rootExamScopes.get(local);

    if (!scope || !slices.includes(scope)) {
      throw new Error(
        `${file.path}: no baseline exam scope in the pinned layout`
      );
    }

    const scopeOwners = exams.get(scope) ?? new Set<string>();

    boundaryExports(project, source, local, owner, exports, placement);
    scopeOwners.add(owner);
    exams.set(scope, scopeOwners);
  }

  if (ledger.size > 0) {
    throw new Error(
      `Ledger block has no matching detector range: ${ledger.keys().next().value}`
    );
  }

  const collisions = collisionRows(exports, units);
  const totals = measures();

  for (const unit of units.values()) {
    aggregate(totals, unit);
  }

  const examScopes = [...exams]
    .toSorted(([a], [b]) => a.localeCompare(b, "en"))
    .map(([scope, owners]) => {
      const score = artifacts.scores[scope];

      if (!score) {
        throw new Error(`${scoresPath}: no grade for ${scope}`);
      }

      return [
        scope,
        {
          owners: [...owners].toSorted(),
          score: { earned: score.earned, possible: score.possible },
        },
      ] as const;
    });

  return {
    baseline: artifacts.ledger.baseline,
    boundaryExportCollisions: collisions,
    examScopes: Object.fromEntries(examScopes),
    ownershipRevision,
    totals: {
      ...totals,
      G9: {
        gradedScopes: examScopes.length,
      },
    },
    units: Object.fromEntries(
      [...units].map(([owner, counts]) => [
        owner,
        {
          ...counts,
          G9: Object.fromEntries(
            examScopes.flatMap(([scope, { owners, score }]) =>
              owners.includes(owner) ? [[scope, score]] : []
            )
          ),
        },
      ])
    ),
  };
};

const validateScores = (scores: Artifacts["scores"]) => {
  coverage(scoresPath, Object.keys(scores), slices);

  for (const [slice, score] of Object.entries(scores)) {
    if (
      !Number.isSafeInteger(score?.earned) ||
      !Number.isSafeInteger(score?.possible) ||
      score.earned < 0 ||
      score.possible <= 0 ||
      score.earned > score.possible
    ) {
      throw new Error(
        `${scoresPath}: ${slice} must have integer earned and possible, with 0 <= earned <= possible and possible > 0`
      );
    }
  }
};

const productionTypeScript = (root: string, commit: string) =>
  git(root, ["ls-tree", "-rz", commit, "--", `${packagePath}/src`])
    .split("\0")
    .filter((entry) => /\.[cm]?tsx?$/u.test(entry));

export const collectBaseline = async (root: string, artifacts: Artifacts) => {
  const baseline = resolveSemBase(root);

  if (
    artifacts.mechanical.version !== 1 ||
    artifacts.mechanical.baseline !== baseline ||
    artifacts.ledger.baseline !== baseline
  ) {
    throw new Error(
      "Expected mechanical report version 1 and both artifacts pinned to sem-base"
    );
  }

  if (
    productionTypeScript(root, foundationSeed).join("\0") !==
    productionTypeScript(root, baseline).join("\0")
  ) {
    throw new Error(
      `Foundation seed ${foundationSeed}: production TypeScript differs from sem-base`
    );
  }

  const counts = parseBudget(
    git(root, ["cat-file", "blob", `${foundationSeed}:${budgetFile}`])
  );

  const expected = gitText(root, [
    "ls-tree",
    "-rz",
    "--name-only",
    baseline,
    "--",
    `${packagePath}/src`,
  ])
    .split("\0")
    .filter((file) => isSourceTs(file.slice(auditPrefix.length)));

  coverage(
    "Mechanical detector",
    artifacts.mechanical.files.map(({ path: file }) => file),
    expected
  );
  coverage(
    "Ownership manifest",
    Object.keys(artifacts.ownership.owners).flatMap((file) =>
      isSourceTs(file) ? [`${auditPrefix}${file}`] : []
    ),
    expected
  );

  validateScores(artifacts.scores);

  const report = await withPinnedTree(root, baseline, async (pinned) => {
    const layout: HistoricalArchitecture = await import(
      pathToFileURL(
        path.join(pinned, packagePath, "test/architecture-graph.ts")
      ).href
    );

    const api = new API({ cwd: pinned });
    const config = path.join(pinned, packagePath, "tsconfig.json");

    try {
      using snapshot = api.updateSnapshot({ openProjects: [config] });

      const project = snapshot.getProject(config);

      if (!project) {
        throw new Error(`Could not load ${config}`);
      }

      return measureProject(project, pinned, artifacts, layout);
    } finally {
      api.close();
    }
  });

  return { ...report, foundationBudget: { counts, seed: foundationSeed } };
};

const json = (root: string, file: string) =>
  JSON.parse(readFileSync(path.join(root, file), "utf-8"));

export const readArtifacts = (root: string): Artifacts => ({
  ledger: json(root, "refactor/ledger/baseline.json"),
  mechanical: json(root, "refactor/audit/mechanical.json"),
  ownership: JSON.parse(
    gitText(root, ["show", `${ownershipRevision}:refactor/ownership.json`])
  ),
  scores: json(root, scoresPath),
});

export const renderBaseline = (
  root: string,
  report: Awaited<ReturnType<typeof collectBaseline>>
) =>
  execFileSync("bun", ["run", "oxfmt", `--stdin-filepath=${outputPath}`], {
    cwd: root,
    encoding: "utf-8",
    input: JSON.stringify(report, null, 2),
  });

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);

    if (args.length > 1 || (args.length === 1 && args[0] !== "--check")) {
      throw new Error("Usage: node tools/refactor/baseline.ts [--check]");
    }

    const text = renderBaseline(
      repo,
      await collectBaseline(repo, readArtifacts(repo))
    );

    const output = path.join(repo, outputPath);

    if (args[0] === "--check") {
      if (readFileSync(output, "utf-8") !== text) {
        throw new Error(
          `${outputPath} is stale; run node tools/refactor/baseline.ts and review the diff.`
        );
      }
    } else {
      writeFileSync(output, text);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
