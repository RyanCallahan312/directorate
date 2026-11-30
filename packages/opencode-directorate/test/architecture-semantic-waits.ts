import assert from "node:assert/strict";
import path from "node:path";

import {
  isArrowFunction,
  isBlock,
  isCallExpression,
  isIdentifier,
  isObjectLiteralExpression,
  isPropertyAssignment,
  isReturnStatement,
  isYieldExpression,
} from "typescript/unstable/ast";
import type { Expression, Node } from "typescript/unstable/ast";
import type { Project } from "typescript/unstable/sync";

import {
  askDag,
  capabilityAnchors,
  familyOf,
} from "./architecture-semantic-capabilities.ts";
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
  wire: string | undefined,
  insideActor: boolean
) => ({
  ...at,
  allowed:
    mode !== "wait" ||
    (caller === destination && !insideActor) ||
    askDag.get(caller)?.includes(destination) === true,
  caller,
  destination,
  insideActor,
  mode,
  operation,
  wire,
});

const installations = new Map<string, ReadonlyMap<string, number>>([
  [
    "reviewTools",
    new Map([
      ["binding.autoReport", 0],
      ["binding.sealed", 1],
    ]),
  ],
  [
    "stationDuties",
    new Map([
      ["station.boot", 2],
      ["station.gap", 3],
      ["station.hear", 5],
      ["station.apply", 6],
    ]),
  ],
  [
    "clearWith",
    new Map([
      ["binding.clearMarker", 0],
      ["review.clearMarker", 0],
    ]),
  ],
]);

const portCaller = (port: string): Family => {
  if (port.startsWith("station.")) {
    return "station";
  }

  return port.startsWith("binding.") ? "binding" : "review";
};

const effectLogicBody = (flow: ReturnType<typeof analyzeFlow>, node: Node) => {
  if (!isCallExpression(node)) {
    return;
  }

  const symbol = flow.symbolOf(node.expression);
  const [config] = node.arguments;

  if (
    !symbol ||
    ![
      "createEffectLogic",
      "createEffectEventStreamLogic",
      "createEffectStreamLogic",
    ].includes(symbol.name) ||
    !declarationIn(
      symbol,
      /\/@xstate\/effect\/dist\/declarations\/src\/effectlogic\.d\.ts$/iu
    ) ||
    !config ||
    !isObjectLiteralExpression(config)
  ) {
    return;
  }

  const property = config.properties.find(
    (item) =>
      isPropertyAssignment(item) &&
      isIdentifier(item.name) &&
      item.name.text === "effect"
  );

  return property && isPropertyAssignment(property)
    ? property.initializer
    : undefined;
};

export const actorWaits = (
  project: Project,
  root: string,
  files: readonly SemanticFile[],
  observedFiles?: ReadonlySet<string>,
  anchors = capabilityAnchors
) => {
  const flow = analyzeFlow(project, root, files, anchors);
  const observations = new Map<string, ReturnType<typeof observation>>();

  const remember = (
    site: Expression,
    caller: Family,
    edges: readonly Reach[],
    wire?: string,
    insideActor = false
  ) => {
    const at = locationOf(root, site);

    for (const edge of edges) {
      const row = observation(at, caller, edge, wire, insideActor);
      observations.set(
        `${at.file}:${at.line}:${caller}:${edge.destination}:${edge.operation}:${edge.mode}:${wire ?? ""}:${insideActor}`,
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

      const capability = flow.registered(flow.symbolOf(node.expression));
      const slots = capability && installations.get(capability.name);

      for (const [port, index] of slots ?? []) {
        const target = node.arguments[index];
        assert.ok(target, `Missing G5 wire argument: ${port}`);
        assert.ok(
          !flow.ports.has(port),
          `Ambiguous G5 wire installation: ${port}`
        );
        flow.ports.set(port, target);
      }
    }
  }

  for (const slots of installations.values()) {
    for (const port of slots.keys()) {
      assert.ok(
        flow.ports.has(port),
        `Missing G5 wire installation: ${port}; update the capability registry`
      );
    }
  }

  for (const [port, target] of flow.ports) {
    const value = flow.read(target);
    const edges = reached(port === "station.boot" ? value : apply(value, []));
    assert.ok(
      edges.length > 0,
      `No actor operation resolved from G5 wire ${port}; update its tracing or registry`
    );

    remember(target, portCaller(port), edges, port, true);
  }

  for (const { nodes, source } of files) {
    const file = path.relative(root, source.fileName);

    if (observedFiles && !observedFiles.has(file)) {
      continue;
    }

    const caller = familyOf(file);

    for (const node of nodes) {
      const actorBody = effectLogicBody(flow, node);

      if (actorBody && caller !== "external") {
        const value = flow.read(actorBody);
        remember(
          actorBody,
          caller,
          [...reached(value), ...reached(apply(value, []))],
          undefined,
          true
        );
      }

      const site = outcome(node);

      if (site) {
        remember(site, caller, reached(flow.read(site)));
      }
    }
  }

  return [...observations.values()];
};
