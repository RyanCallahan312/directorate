import assert from "node:assert/strict";
import path from "node:path";

import { Predicate } from "effect";
import type { Schema } from "effect";
import { SyntaxKind } from "tsrs/ast";
import type { Node } from "tsrs/ast";
import {
  isCallExpression,
  isExportDeclaration,
  isImportDeclaration,
  isImportTypeNode,
  isLiteralTypeNode,
  isNamedExports,
  isNamedImports,
  isQualifiedName,
  isStringLiteralLikeNode,
} from "tsrs/ast/is";
import type { Project } from "tsrs/async";

import {
  relativePosix,
  semanticFiles,
  toPosix,
} from "./arbitraries/project-sources.ts";
import { unalias } from "./resolved-types.ts";

const moduleUse = (node: Node) => {
  if (isImportDeclaration(node)) {
    // With verbatimModuleSyntax, even `import { type T }` emits `import {}`.
    return {
      target: node.moduleSpecifier,
      kind:
        node.importClause?.phaseModifier === SyntaxKind.TypeKeyword
          ? "type"
          : "eager",
    } as const;
  }

  if (isExportDeclaration(node)) {
    return {
      target: node.moduleSpecifier,
      kind: node.isTypeOnly ? "type" : "eager",
    } as const;
  }

  if (isImportTypeNode(node) && isLiteralTypeNode(node.argument)) {
    return { target: node.argument.literal, kind: "type" } as const;
  }

  return isCallExpression(node) &&
    node.expression.kind === SyntaxKind.ImportKeyword
    ? ({ target: node.arguments[0], kind: "lazy" } as const)
    : undefined;
};

interface Edge {
  readonly from: string;
  readonly to: string;
  readonly kind: "type" | "lazy" | "eager";
}

export const resolvedEdges = async (project: Project, sourceRoot: string) => {
  const { program } = project;
  assert.equal(program.getCompilerOptions().verbatimModuleSyntax, true);
  const files = await semanticFiles(project, sourceRoot);

  const edges = await Promise.all(
    files.flatMap(({ nodes, source }) =>
      nodes.map(async (node): Promise<Edge | undefined> => {
        const use = moduleUse(node);

        if (!use?.target || !isStringLiteralLikeNode(use.target)) {
          return undefined;
        }

        const specifier = use.target.text;

        return await program
          .getResolvedModuleFromModuleSpecifier(use.target, source.fileName)
          .then((resolution): Edge | undefined => {
            if (resolution === undefined) {
              assert.ok(
                !/^(?:#|\.\.?\/)/u.test(specifier),
                `Cannot resolve ${specifier} in ${source.fileName}`
              );

              return undefined;
            }

            const to = relativePosix(sourceRoot, resolution.resolvedFileName);

            return to.startsWith("../")
              ? undefined
              : {
                  from: relativePosix(sourceRoot, source.fileName),
                  to,
                  kind: source.isDeclarationFile ? "type" : use.kind,
                };
          });
      })
    )
  );

  return edges.filter((edge) => edge !== undefined);
};

// Undefined means the module object is exposed as a whole (namespace, star,
// or dynamic import); an empty list is a side-effect-only import.
const importedNames = (node: Node): readonly string[] | undefined => {
  if (isImportDeclaration(node)) {
    const clause = node.importClause;
    const bindings = clause?.namedBindings;

    if (bindings && !isNamedImports(bindings)) {
      return undefined;
    }

    const clauseItems = clause?.name ? ["default"] : [];

    const bindingsItems =
      bindings?.elements.map(
        (element) => (element.propertyName ?? element.name).text
      ) ?? [];

    return [...clauseItems, ...bindingsItems];
  }

  if (
    isExportDeclaration(node) &&
    node.exportClause &&
    isNamedExports(node.exportClause)
  ) {
    return node.exportClause.elements.map(
      (element) => (element.propertyName ?? element.name).text
    );
  }

  if (isImportTypeNode(node) && node.qualifier) {
    let name = node.qualifier;

    while (isQualifiedName(name)) {
      name = name.left;
    }

    return [name.text];
  }

  return undefined;
};

const exportTargets = (entry: Schema.Json): string[] => {
  if (Predicate.isString(entry)) {
    return [entry];
  }

  return entry !== null &&
    !Predicate.isBoolean(entry) &&
    !Predicate.isNumber(entry)
    ? Object.values(entry).flatMap(exportTargets)
    : [];
};

export const externalEntryFiles = (exports: Schema.Json) =>
  new Set([
    ...exportTargets(exports).map((target) => toPosix(path.normalize(target))),
    "src/index.ts",
    "src/tui.ts",
    "src/gui.ts",
    "src/rpc.ts",
  ]);

export const sliceEntryExports = async (
  project: Project,
  packageRoot: string,
  externalEntries: ReadonlySet<string>
) => {
  const { checker, program } = project;
  const files = await semanticFiles(project, packageRoot);

  const entries = new Map(
    await Promise.all(
      files
        .filter(({ source }) =>
          /^src\/(?<slice>[^/]+)\/\k<slice>\.ts$/u.test(
            relativePosix(packageRoot, source.fileName)
          )
        )
        .map(async ({ source }) => {
          const module = await checker.getSymbolOfSourceFile(source.fileName);
          assert.ok(module, `Missing slice entry module ${source.fileName}`);
          const exports = await checker.getExportsOfModule(module);
          const file = relativePosix(packageRoot, source.fileName);

          return [
            file,
            await Promise.all(
              exports.map(async (exported) => {
                const symbol = await unalias(checker, exported);

                return {
                  file,
                  name: exported.name,
                  reExport: !symbol.declarations.some(
                    (declaration) =>
                      toPosix(declaration.path) ===
                      toPosix(program.getCanonicalFileName(source.fileName))
                  ),
                  external: externalEntries.has(file),
                  production: new Set<string>(),
                  tests: new Set<string>(),
                };
              })
            ),
          ] as const;
        })
    )
  );

  await Promise.all(
    files.flatMap(({ nodes, source }) => {
      const from = relativePosix(packageRoot, source.fileName);

      if (!/^(?:src|test)\//u.test(from)) {
        return [];
      }

      const consumes = async (node: Node) => {
        const target = moduleUse(node)?.target;

        if (!target || !isStringLiteralLikeNode(target)) {
          return;
        }

        const resolution = await program.getResolvedModuleFromModuleSpecifier(
          target,
          source.fileName
        );

        if (!resolution || resolution.resolvedFileName === source.fileName) {
          return;
        }

        const exports = entries.get(
          relativePosix(packageRoot, resolution.resolvedFileName)
        );

        if (!exports) {
          return;
        }

        const names = importedNames(node);

        for (const entry of exports) {
          if (names === undefined || names.includes(entry.name)) {
            const consumers = from.startsWith("src/")
              ? entry.production
              : entry.tests;

            consumers.add(from);
          }
        }
      };

      return nodes.map(consumes);
    })
  );

  return [...entries.values()].flat();
};

export const unusedSliceEntryReExports = (
  entries: Awaited<ReturnType<typeof sliceEntryExports>>
) =>
  entries
    .filter(
      (entry) =>
        entry.reExport && !entry.external && entry.production.size === 0
    )
    .map(
      ({ file, name, tests }) =>
        `${file}:${name} has no production consumers${tests.size === 0 ? "" : ` (test-only: ${[...tests].toSorted().join(", ")})`}`
    )
    .toSorted();

const platformSubdomains = ["claims", "git", "host", "mailroom", "station"];

// Why: These are top-level Platform leaves shared across the subdomains.
const sharedLeaves = new Set([
  "platform/activation-id.ts",
  "platform/command.ts",
  "platform/error.ts",
  "platform/hash.ts",
  "platform/host-id.ts",
  "platform/permits.ts",
  "platform/process-identity.ts",
  "platform/stored.ts",
  "platform/utf8.ts",
]);

const facades = [
  ...platformSubdomains.map((domain) => `platform/${domain}`),
  "records/lease",
  "review/binding",
];

const platformOwner = (file: string) =>
  platformSubdomains.find(
    (domain) =>
      file === `platform/${domain}.ts` || file.startsWith(`platform/${domain}/`)
  );

const sharedSeams = new Set([
  // Why: Station consumes and refreshes session hints without owning the claims table.
  "platform/claims/session-hints.ts",
  // Why: Mailroom uses the branded key and claim-family schema without table access.
  "platform/claims/claim-key.ts",
  // Why: Station and the Host adapter share one callback deadline contract.
  "platform/host/hook-deadline.ts",
  // Why: Station and multiple slices interpret the same host record shapes.
  "platform/host/records.ts",
]);

const platformEntry = "platform/platform.ts";

// Why: These particular subdomain modules supply Platform's public capability exports.
const entryExports = new Set([
  "platform/git/worktree.ts",
  "platform/host/adapter.ts",
  "platform/mailroom/keyed-actor-family.ts",
  "platform/mailroom/reply-channel.ts",
]);

export const boundaryViolations = (edges: readonly Edge[]) =>
  edges
    .flatMap(({ from, to, kind }) => {
      if (
        facades.some(
          (facade) => to === `${facade}.ts` && from.startsWith(`${facade}/`)
        )
      ) {
        return [`Facade back-edge (${kind}): ${from} -> ${to}`];
      }

      const owner = platformOwner(to);

      if (
        to.startsWith("platform/") &&
        !(owner !== undefined && owner !== "") &&
        !sharedLeaves.has(to) &&
        to !== platformEntry
      ) {
        return [`Unclassified platform module: ${to}`];
      }

      if (
        owner !== undefined &&
        to !== `platform/${owner}.ts` &&
        platformOwner(from) !== owner &&
        !sharedSeams.has(to) &&
        !(from === platformEntry && entryExports.has(to))
      ) {
        return [`Private platform module (${kind}): ${from} -> ${to}`];
      }

      return [];
    })
    .toSorted();

type Graph = ReadonlyMap<string, ReadonlySet<string>>;

const eagerGraph = (edges: readonly Edge[]) => {
  const graph = new Map<string, Set<string>>();

  for (const { from, to, kind } of edges) {
    if (kind === "eager") {
      const dependencies = graph.get(from) ?? new Set<string>();
      dependencies.add(to);
      graph.set(from, dependencies);
    }
  }

  return graph;
};

const stronglyConnected = (graph: Graph) => {
  const components: string[][] = [];
  const active = new Set<string>();
  const stack: string[] = [];
  const index = new Map<string, number>();

  const connect = (vertex: string): number => {
    const start = index.size;
    let low = start;
    index.set(vertex, start);
    active.add(vertex);
    stack.push(vertex);

    for (const next of graph.get(vertex) ?? []) {
      const visited = index.get(next);

      if (visited === undefined) {
        low = Math.min(low, connect(next));
      } else if (active.has(next)) {
        low = Math.min(low, visited);
      }
    }

    if (low === start) {
      const component: string[] = [];

      while (stack.length > 0) {
        const member = stack.pop();
        assert.ok(member !== undefined && member !== "");
        component.push(member);
        active.delete(member);

        if (member === vertex) {
          break;
        }
      }

      components.push(component);
    }

    return low;
  };

  for (const vertex of graph.keys()) {
    if (!index.has(vertex)) {
      connect(vertex);
    }
  }

  return components;
};

const shortestCycle = (graph: Graph, component: readonly string[]) => {
  const members = new Set(component);

  const cycleFrom = (start: string) => {
    const queue = [[start]];
    const seen = new Set([start]);

    for (const route of queue) {
      const last = route.at(-1);
      assert.ok(last !== undefined && last !== "");

      const edges = graph.get(last) ?? [];

      for (const next of [...edges].toSorted()) {
        if (next === start) {
          return [...route, start];
        }

        if (members.has(next) && !seen.has(next)) {
          seen.add(next);
          queue.push([...route, next]);
        }
      }
    }

    return [];
  };

  return component
    .toSorted()
    .values()
    .map(cycleFrom)
    .filter((cycle) => cycle.length > 0)
    .toArray()
    .toSorted((left, right) => left.length - right.length)[0];
};

export const eagerCycles = (edges: readonly Edge[]) => {
  const graph = eagerGraph(edges);

  return stronglyConnected(graph)
    .flatMap((component) => {
      const cycle = shortestCycle(graph, component);

      return cycle ? [`Eager module cycle: ${cycle.join(" -> ")}`] : [];
    })
    .toSorted();
};
