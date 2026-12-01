import assert from "node:assert/strict";
import path from "node:path";

import {
  isArrowFunction,
  isBlock,
  isCallExpression,
  isClassDeclaration,
  isComputedPropertyName,
  isExportSpecifier,
  isFunctionExpression,
  isIdentifier,
  isImportSpecifier,
  isObjectLiteralExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isQualifiedName,
  isReturnStatement,
  isSpreadAssignment,
  isStringLiteral,
  isTypeQueryNode,
  isTypeReferenceNode,
  isVariableDeclaration,
  isYieldExpression,
} from "typescript/unstable/ast";
import type {
  CallExpression,
  Expression,
  FunctionExpression,
  Node,
} from "typescript/unstable/ast";
import type { Project } from "typescript/unstable/sync";

import {
  askDag,
  bindingServicePorts,
  capabilityAnchors,
  familyOf,
  leafName,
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
      ["station.missed", 8],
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

const hostHooks = new Map([
  ["experimental.idle", "host.shipIdle"],
  ["context", "host.shipContext"],
]);

type Flow = ReturnType<typeof analyzeFlow>;

const registeredName = (flow: Flow, node: Node | undefined) =>
  node && flow.registered(flow.symbolOf(node))?.name;

const provider = (flow: Flow, node: CallExpression) => {
  const symbol = flow.symbolOf(node.expression);

  return (
    symbol?.name === "provideService" &&
    declarationIn(symbol, /\/effect\/(?:dist|src)\/Effect\./iu)
  );
};

const factory = (flow: Flow, node: Node, name: string) => {
  for (let owner = node.parent; owner; owner = owner.parent) {
    if (
      isFunctionExpression(owner) &&
      isCallExpression(owner.parent) &&
      isVariableDeclaration(owner.parent.parent) &&
      registeredName(flow, owner.parent.parent.name) === name
    ) {
      return owner;
    }
  }
};

const boundIn = (site: CallExpression, owner: FunctionExpression) => {
  const { parent } = site;

  return (
    isYieldExpression(parent) &&
    parent.asteriskToken &&
    isVariableDeclaration(parent.parent) &&
    parent.parent.parent.parent.parent === owner.body
  );
};

const registrationInput = (flow: Flow, call: CallExpression) => {
  const symbol = flow.symbolOf(call.expression);

  if (provider(flow, call) && call.arguments.length === 3) {
    return call.arguments[0];
  }

  if (symbol?.name !== "pipe") {
    return;
  }

  const member = declarationIn(
    symbol,
    /\/effect\/(?:dist|src)\/(?:Effect|Pipeable)\./iu
  );

  const standalone = declarationIn(
    symbol,
    /\/effect\/(?:dist|src)\/Function\./iu
  );

  const steps = standalone ? call.arguments.slice(1) : call.arguments;

  if (
    !steps.every(
      (step) =>
        isCallExpression(step) &&
        step.arguments.length === 2 &&
        provider(flow, step)
    )
  ) {
    return;
  }

  if (standalone) {
    return call.arguments[0];
  }

  if (member && isPropertyAccessExpression(call.expression)) {
    return call.expression.expression;
  }
};

const provisionRoot = (flow: Flow, step: CallExpression) => {
  let site = step;

  if (step.arguments.length === 2) {
    const { parent } = step;

    if (
      !isCallExpression(parent) ||
      !parent.arguments.includes(step) ||
      !registrationInput(flow, parent) ||
      provider(flow, parent)
    ) {
      return;
    }

    site = parent;
  }

  for (let depth = 0; depth < 16; depth += 1) {
    const { parent } = site;
    const outer = isPropertyAccessExpression(parent) ? parent.parent : parent;

    if (!isCallExpression(outer) || registrationInput(flow, outer) !== site) {
      return site;
    }

    site = outer;
  }
};

const bindingRegistration = (flow: Flow, root: CallExpression | undefined) => {
  assert.ok(
    root,
    "G5 Binding services must share the registration's provision pipe"
  );
  let registration: Expression = root;

  for (
    let depth = 0;
    depth < 16 && isCallExpression(registration);
    depth += 1
  ) {
    const input = registrationInput(flow, registration);

    if (!input) {
      break;
    }

    registration = input;
  }

  const bindings = factory(flow, root, "bindings");
  assert.ok(
    bindings &&
      boundIn(root, bindings) &&
      isCallExpression(registration) &&
      leafName(registration.expression) === "register" &&
      declarationIn(
        flow.symbolOf(registration.expression),
        /\/platform\/mailroom\.ts$/u
      ),
    "G5 Binding services must provision the Binding registration"
  );
  const [spec] = registration.arguments;
  assert.ok(
    spec && isObjectLiteralExpression(spec),
    "Missing G5 Binding registration spec"
  );

  const hydrate = spec.properties.findLast(
    (item) =>
      isSpreadAssignment(item) ||
      (item.name &&
        (isComputedPropertyName(item.name) ||
          ((isIdentifier(item.name) || isStringLiteral(item.name)) &&
            item.name.text === "hydrate")))
  );

  assert.ok(
    hydrate &&
      isPropertyAssignment(hydrate) &&
      isArrowFunction(hydrate.initializer) &&
      isCallExpression(hydrate.initializer.body) &&
      declarationIn(
        flow.symbolOf(hydrate.initializer.body.expression),
        /\/@xstate\/effect\//u
      ) &&
      leafName(hydrate.initializer.body.expression) === "createEffectActor" &&
      registeredName(flow, hydrate.initializer.body.arguments[0]) ===
        "bindingMachine",
    "G5 Binding registration must hydrate the resolved Binding machine"
  );

  return bindings;
};

// shortcut: prove the single Binding registration and forwarding hop; reject new provisioning shapes until traced.
const bindingProviders = (
  flow: Flow,
  calls: readonly CallExpression[],
  tools: CallExpression | undefined
) => {
  const entrances = calls.filter(
    ({ expression }) => registeredName(flow, expression) === "bindings"
  );

  const [entrance] = entrances;
  assert.ok(
    entrance && entrances.length === 1,
    "Expected one G5 Binding entrance"
  );
  const forwarding = factory(flow, entrance, "reviewTools");
  assert.ok(
    forwarding && boundIn(entrance, forwarding),
    "Missing G5 Binding forwarding hop"
  );

  const steps = calls.filter((node) => node.arguments.some(flow.bindingPort));
  let root: CallExpression | undefined;

  for (const step of steps) {
    const [tag, value] = step.arguments.slice(
      step.arguments.length === 3 ? 1 : 0
    );

    const port = flow.bindingPort(tag);
    const provided = provisionRoot(flow, step);

    assert.ok(
      port && value && provided && (!root || root === provided),
      "Conflicting G5 Binding service installation"
    );
    assert.ok(
      !flow.provided.has(port),
      `Ambiguous G5 Binding service installation: ${port}`
    );
    root = provided;
    flow.provided.set(port, value);
  }

  for (const port of bindingServicePorts.values()) {
    assert.ok(
      flow.provided.has(port),
      `Missing G5 Binding service installation: ${port}`
    );
  }

  const bindings = bindingRegistration(flow, root);

  for (const [i, parameter] of bindings.parameters.entries()) {
    const id = flow.symbolOf(parameter.name)?.id;
    const arg = entrance.arguments[i];

    const forwarded: number = forwarding.parameters.findIndex(
      ({ name }) => flow.symbolOf(name)?.id === (arg && flow.symbolOf(arg)?.id)
    );

    const target: Expression | undefined = tools?.arguments[forwarded];
    assert.ok(
      id !== undefined && target,
      "Unresolved G5 Binding provider argument"
    );
    flow.providerInputs.set(id, target);
  }
};

const typeOrExport = (node: Node) => {
  let { parent } = node;

  while (isQualifiedName(parent)) {
    ({ parent } = parent);
  }

  return (
    isImportSpecifier(parent) ||
    isExportSpecifier(parent) ||
    isTypeReferenceNode(parent) ||
    isTypeQueryNode(parent)
  );
};

const checkBindingTagUse = (flow: Flow, node: Node) => {
  if (
    !(isIdentifier(node) || isPropertyAccessExpression(node)) ||
    !flow.bindingPort(node)
  ) {
    return;
  }

  const { parent } = node;
  assert.ok(
    isClassDeclaration(parent) ||
      typeOrExport(node) ||
      (isYieldExpression(parent) && parent.asteriskToken) ||
      (isCallExpression(parent) && provider(flow, parent)) ||
      (isPropertyAccessExpression(parent) &&
        (parent.name === node ||
          (["use", "useSync", "of"].includes(parent.name.text) &&
            isCallExpression(parent.parent) &&
            parent.parent.expression === parent &&
            declarationIn(
              flow.symbolOf(parent),
              /\/effect\/(?:dist|src)\/Context\./iu
            )))),
    "Unsupported G5 Binding service reference; cannot prove unique provisioning"
  );
};

const hostWire = (flow: Flow, node: CallExpression, caller: Family) => {
  const [event] = node.arguments;
  const symbol = flow.symbolOf(node.expression);

  if (
    caller === "ship" &&
    isYieldExpression(node.parent) &&
    event &&
    isStringLiteral(event) &&
    symbol?.name === "hook" &&
    declarationIn(
      symbol,
      /\/@opencode\/plugin\/dist\/effect\/session\.d\.ts$/iu
    )
  ) {
    return hostHooks.get(event.text);
  }
};

const missedConsumer = (flow: Flow, node: CallExpression) => {
  for (let current = node.parent; current; current = current.parent) {
    if (isVariableDeclaration(current)) {
      const symbol = flow.symbolOf(current.name);
      const target: Expression | undefined = current.initializer;

      if (symbol && target) {
        return { id: symbol.id, target };
      }

      return;
    }
  }
};

const installWires = (
  flow: Flow,
  files: readonly SemanticFile[],
  root: string
) => {
  const called = new Set<number>();
  const missed = new Map<number, Expression>();
  const calls: CallExpression[] = [];
  let tools: CallExpression | undefined;

  const bind = (port: string, target: Expression | undefined) => {
    assert.ok(target, `Missing G5 wire argument: ${port}`);
    assert.ok(!flow.ports.has(port), `Ambiguous G5 wire installation: ${port}`);
    flow.ports.set(port, target);
  };

  // shortcut: register new installers when a family adds or replaces a wire.
  for (const { nodes, source } of files) {
    const caller = familyOf(path.relative(root, source.fileName));

    for (const node of nodes) {
      checkBindingTagUse(flow, node);

      if (!isCallExpression(node)) {
        continue;
      }

      const symbol = flow.symbolOf(node.expression);
      const cap = flow.registered(symbol);
      const slots = cap && installations.get(cap.name);

      if (cap?.name === "bindings" || provider(flow, node)) {
        calls.push(node);
      }

      if (cap?.name === "reviewTools") {
        tools = node;
      }

      if (symbol) {
        called.add(symbol.id);
      }

      for (const [port, index] of slots ?? []) {
        bind(port, node.arguments[index]);
      }

      const hook = hostWire(flow, node, caller);

      if (hook) {
        bind(hook, node.arguments[1]);
      }

      if (
        cap?.name === "missed" &&
        cap.destination === "station" &&
        caller === "station"
      ) {
        const consumer = missedConsumer(flow, node);
        assert.ok(consumer, "Missing G5 callback execution for station.missed");
        missed.set(consumer.id, consumer.target);
      }
    }
  }

  bindingProviders(flow, calls, tools);

  const required = [
    ...[...installations.values()].flatMap((slots) => [...slots.keys()]),
    ...hostHooks.values(),
  ];

  for (const port of required) {
    assert.ok(
      flow.ports.has(port),
      `Missing G5 wire installation: ${port}; update the capability registry`
    );
  }

  const consumers = [...missed].flatMap(([id, target]) =>
    called.has(id) ? [target] : []
  );

  assert.equal(
    consumers.length,
    1,
    "Expected one executed G5 consumer for station.missed"
  );

  const [consumer] = consumers;
  assert.ok(consumer);

  return consumer;
};

const portCaller = (port: string): Family => {
  if (port.startsWith("host.")) {
    return "external";
  }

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
        `${at.file}:${at.line}:${at.column}:${caller}:${edge.destination}:${edge.operation}:${edge.mode}:${wire ?? ""}:${insideActor}`,
        row
      );
    }
  };

  const missed = installWires(flow, files, root);

  flow.wireBindingServices();

  for (const [port, target] of flow.ports) {
    const value = flow.read(port === "station.missed" ? missed : target);
    const edges = reached(port === "station.boot" ? value : apply(value, []));
    assert.ok(
      edges.length > 0,
      `No actor operation resolved from G5 wire ${port}; update its tracing or registry`
    );

    const caller = portCaller(port);

    remember(target, caller, edges, port, caller !== "external");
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
