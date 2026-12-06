import assert from "node:assert/strict";
import path from "node:path";

import { SyntaxKind } from "typescript/ast";
import type { Node } from "typescript/ast";
import {
  isCallExpression,
  isExportDeclaration,
  isImportDeclaration,
  isImportTypeNode,
  isLiteralTypeNode,
  isStringLiteralLikeNode,
} from "typescript/ast/is";
import type { Project } from "typescript/async";

import { semanticFiles } from "./arbitraries/project-sources.ts";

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

  if (
    isCallExpression(node) &&
    node.expression.kind === SyntaxKind.ImportKeyword
  ) {
    return { target: node.arguments[0], kind: "lazy" } as const;
  }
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
      nodes.flatMap((node) => {
        const use = moduleUse(node);

        if (!use?.target || !isStringLiteralLikeNode(use.target)) {
          return [];
        }

        const specifier = use.target.text;

        return program
          .getResolvedModuleFromModuleSpecifier(use.target, source.fileName)
          .then((resolution): Edge | undefined => {
            if (resolution === undefined) {
              assert.ok(
                !/^(?:#|\.\.?\/)/u.test(specifier),
                `Cannot resolve ${specifier} in ${source.fileName}`
              );

              return;
            }

            const to = path.relative(sourceRoot, resolution.resolvedFileName);

            return to.startsWith("../")
              ? undefined
              : {
                  from: path.relative(sourceRoot, source.fileName),
                  to,
                  kind: source.isDeclarationFile ? "type" : use.kind,
                };
          });
      })
    )
  );

  return edges.filter((edge) => edge !== undefined);
};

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
        !owner &&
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
        assert.ok(member);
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
      assert.ok(last);

      for (const next of [...(graph.get(last) ?? [])].toSorted()) {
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
