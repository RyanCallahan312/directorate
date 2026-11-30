import path from "node:path";

import {
  isArrowFunction,
  isBlock,
  isCallExpression,
  isReturnStatement,
  isYieldExpression,
} from "typescript/unstable/ast";
import type { Expression, Node } from "typescript/unstable/ast";
import type { Project } from "typescript/unstable/sync";

import { askDag, familyOf } from "./architecture-semantic-capabilities.ts";
import type { Family } from "./architecture-semantic-capabilities.ts";
import { apply, analyzeFlow, reached } from "./architecture-semantic-flow.ts";
import type { Reach } from "./architecture-semantic-flow.ts";
import { declarationIn, locationOf } from "./architecture-semantic-project.ts";
import type { SemanticFile } from "./architecture-semantic-project.ts";

export const askCycles = (
  dag: ReadonlyMap<Family, readonly Family[]> = askDag
) => {
  const cycles: Family[][] = [];
  const visited = new Set<Family>();

  const visit = (ancestry: readonly Family[], family: Family) => {
    if (ancestry.includes(family)) {
      cycles.push([...ancestry, family]);

      return;
    }

    if (!visited.has(family)) {
      for (const next of dag.get(family) ?? []) {
        visit([...ancestry, family], next);
      }

      visited.add(family);
    }
  };

  for (const family of dag.keys()) {
    visit([], family);
  }

  return cycles;
};

const outcome = (node: Node) => {
  if (isYieldExpression(node) || isReturnStatement(node)) {
    return node.expression;
  }

  if (isArrowFunction(node) && !isBlock(node.body)) {
    return node.body;
  }
};

const observation = (
  at: ReturnType<typeof locationOf>,
  caller: Family,
  { destination, mode, operation }: Reach,
  wire: string | undefined
) => ({
  ...at,
  allowed:
    mode !== "wait" ||
    caller === destination ||
    askDag.get(caller)?.includes(destination) === true,
  caller,
  destination,
  mode,
  operation,
  wire,
});

const portCaller = (port: string): Family => {
  if (port.startsWith("station.")) {
    return "station";
  }

  return port.startsWith("binding.") ? "binding" : "review";
};

export const actorWaits = (
  project: Project,
  root: string,
  files: readonly SemanticFile[],
  observedFiles?: ReadonlySet<string>
) => {
  const flow = analyzeFlow(project, root, files);
  const observations = new Map<string, ReturnType<typeof observation>>();

  const remember = (
    site: Expression,
    caller: Family,
    edges: readonly Reach[],
    wire?: string
  ) => {
    const at = locationOf(root, site);

    for (const edge of edges) {
      const row = observation(at, caller, edge, wire);
      observations.set(
        `${at.file}:${at.line}:${caller}:${edge.destination}:${edge.operation}:${edge.mode}:${wire ?? ""}`,
        row
      );
    }
  };

  // shortcut: these ports have explicit installers; register new installers when a family adds or moves a wire.
  for (const { nodes } of files) {
    for (const node of nodes) {
      if (!isCallExpression(node)) {
        continue;
      }

      const symbol = flow.symbolOf(node.expression);

      const bind = (index: number, port: string) => {
        const target = node.arguments[index];

        if (target) {
          flow.ports.set(port, target);
        }
      };

      if (
        symbol?.name === "reviewTools" &&
        declarationIn(symbol, /\/workflow\/review\/tools\.ts$/u)
      ) {
        bind(0, "binding.autoReport");
        bind(1, "binding.sealed");
      }

      if (
        symbol?.name === "stationDuties" &&
        declarationIn(symbol, /\/platform\/station\.ts$/u)
      ) {
        bind(2, "station.boot");
        bind(3, "station.gap");
        bind(5, "station.hear");
        bind(6, "station.apply");
      }

      if (
        symbol?.name === "clearWith" &&
        declarationIn(symbol, /\/workflow\/review\/bureau\.ts$/u)
      ) {
        bind(0, "binding.clearMarker");
        bind(0, "review.clearMarker");
      }
    }
  }

  for (const [port, target] of flow.ports) {
    const value = flow.read(target);

    remember(
      target,
      portCaller(port),
      reached(port === "station.boot" ? value : apply(value, [])),
      port
    );
  }

  for (const { nodes, source } of files) {
    const file = path.relative(root, source.fileName);

    if (observedFiles && !observedFiles.has(file)) {
      continue;
    }

    const caller = familyOf(file);

    for (const node of nodes) {
      const site = outcome(node);

      if (site) {
        remember(site, caller, reached(flow.read(site)));
      }
    }
  }

  return [...observations.values()];
};
