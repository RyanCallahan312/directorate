import assert from "node:assert/strict";
import path from "node:path";

import {
  isArrowFunction,
  isArrayLiteralExpression,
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
  isPropertyDeclaration,
  isQualifiedName,
  isReturnStatement,
  isSpreadAssignment,
  isStringLiteral,
  isTypeQueryNode,
  isTypeReferenceNode,
  isVariableDeclaration,
  isYieldExpression,
} from "typescript/unstable/ast";
import type { CallExpression, Expression, Node } from "typescript/unstable/ast";
import { TypeFlags } from "typescript/unstable/sync";
import type { Project, Type } from "typescript/unstable/sync";

import {
  askDag,
  bindingTags,
  capabilityAnchors,
  familyOf,
} from "./architecture-semantic-capabilities.ts";
import type { Family } from "./architecture-semantic-capabilities.ts";
import { apply, analyzeFlow, reached } from "./architecture-semantic-flow.ts";
import type {
  Reach,
  ServiceInstallation,
} from "./architecture-semantic-flow.ts";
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

const effectCall = (
  flow: Flow,
  input: Node | undefined,
  name: string,
  module: RegExp
) => {
  if (input && isCallExpression(input)) {
    const symbol = flow.symbolOf(input.expression);

    if (symbol?.name === name && declarationIn(symbol, module)) {
      return input;
    }
  }
};

const layerModule = /\/effect\/(?:dist|src)\/Layer\./iu;
const effectModule = /\/effect\/(?:dist|src)\/Effect\./iu;
const contextModule = /\/effect\/(?:dist|src)\/Context\./iu;
const functionModule = /\/effect\/(?:dist|src)\/Function\./iu;

const shipAssembly = (flow: Flow, office: Node | undefined) => {
  const initializer =
    office && isVariableDeclaration(office) && office.initializer;

  assert.ok(
    initializer &&
      isCallExpression(initializer) &&
      effectCall(flow, initializer.expression, "fn", effectModule),
    "G5 requires the registerShip provisioning call"
  );

  const [, ...steps] = initializer.arguments;

  assert.equal(steps.length, 1, "G5 requires one registerShip provision step");

  const provided = effectCall(flow, steps[0], "provide", effectModule);

  const [input] = provided?.arguments ?? [];
  const from = input && flow.symbolOf(input);
  const declaration = from?.valueDeclaration?.resolve();

  assert.ok(
    provided?.arguments.length === 1 &&
      flow.registered(from)?.name === "shipCapabilities" &&
      declaration &&
      isVariableDeclaration(declaration),
    "G5 requires the actual shipCapabilities variable in registerShip provision"
  );

  const assembly = effectCall(
    flow,
    declaration.initializer,
    "mergeAll",
    layerModule
  );

  assert.ok(assembly, "G5 requires shipCapabilities to use Layer.mergeAll");

  return { assembly, provided };
};

const initializerOf = (flow: Flow, entry: Expression) => {
  const declaration = flow.symbolOf(entry)?.valueDeclaration?.resolve();

  return declaration &&
    (isVariableDeclaration(declaration) || isPropertyDeclaration(declaration))
    ? declaration.initializer
    : undefined;
};

const typeProvides = (
  project: Project,
  type: Type | undefined,
  service: number,
  diagnostic: string
): boolean => {
  assert.ok(
    type && type.flags !== TypeFlags.Any && type.flags !== TypeFlags.Unknown,
    diagnostic
  );

  if (type.isUnionType() || type.isIntersectionType()) {
    return type
      .getTypes()
      .some((member) => typeProvides(project, member, service, diagnostic));
  }

  if (type.isTupleType()) {
    return project.checker
      .getTypeArguments(type)
      .some((member) => typeProvides(project, member, service, diagnostic));
  }

  const symbol = type.getSymbol();

  if (
    !type.isTypeReference() ||
    !(
      declarationIn(symbol, layerModule) || declarationIn(symbol, contextModule)
    )
  ) {
    return false;
  }

  const [output] = project.checker.getTypeArguments(type);

  assert.ok(
    output &&
      output.flags !== TypeFlags.Any &&
      output.flags !== TypeFlags.Unknown,
    diagnostic
  );

  return (output.isUnionType() ? output.getTypes() : [output]).some(
    (provided) => provided.getSymbol()?.id === service
  );
};

const stampLayer = (
  project: Project,
  flow: Flow,
  entry: Expression,
  service: number,
  diagnostic: string,
  seen = new Set<Expression>()
): ServiceInstallation => {
  assert.ok(!seen.has(entry), diagnostic);
  seen.add(entry);

  const binding = initializerOf(flow, entry);

  if (binding) {
    return stampLayer(project, flow, binding, service, diagnostic, seen);
  }

  const merge = effectCall(flow, entry, "mergeAll", layerModule);

  const siblings =
    merge?.arguments ??
    (isArrayLiteralExpression(entry) ? entry.elements : undefined);

  if (siblings) {
    const types = project.checker.getTypeAtLocation(siblings);

    const selected = siblings.findLast((_, i) =>
      typeProvides(project, types[i], service, diagnostic)
    );

    assert.ok(selected, diagnostic);

    return stampLayer(project, flow, selected, service, diagnostic, seen);
  }

  const build = effectCall(flow, entry, "effect", layerModule);
  const install = build ?? effectCall(flow, entry, "succeed", layerModule);
  const [key, input] = install?.arguments ?? [];

  assert.ok(
    install?.arguments.length === 2 &&
      key &&
      flow.symbolOf(key)?.id === service &&
      input,
    diagnostic
  );

  return { diagnostic, id: service, input, mode: build ? "effect" : "value" };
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

const provisionTargets = (flow: Flow, node: CallExpression) => {
  if (flow.dataFirstProvides.has(node)) {
    const [effect] = node.arguments;

    return effect && [effect];
  }

  const { parent } = node;

  if (!isCallExpression(parent)) {
    return;
  }

  const symbol = flow.symbolOf(parent.expression);

  const position = parent.arguments.indexOf(node);

  if (symbol?.name === "pipe" && position !== -1) {
    const preceding = parent.arguments.slice(0, position);

    if (declarationIn(symbol, functionModule)) {
      return position > 0 ? preceding : undefined;
    }

    if (
      isPropertyAccessExpression(parent.expression) &&
      declarationIn(symbol, /\/effect\/(?:dist|src)\/Pipeable\./iu)
    ) {
      return [parent.expression.expression, ...preceding];
    }
  }
};

const ancestry = (site: Node) => {
  const nodes: Node[] = [];

  for (let node: Node | undefined = site; node; node = node.parent) {
    nodes.push(node);
  }

  return nodes;
};

const dataFirstProvision = (
  project: Project,
  name: string,
  node: CallExpression
) => {
  const [, second, third] = node.arguments;

  if (third || name === "provideContext") {
    return Boolean(second);
  }

  return (
    name === "provide" &&
    second &&
    project.checker.getResolvedSignature(node)?.getParameters()[0]?.name ===
      "self"
  );
};

const stampInstallation = (
  project: Project,
  flow: Flow,
  name: string,
  source: Expression,
  input: Expression | undefined,
  service: number,
  diagnostic: string
): ServiceInstallation | undefined => {
  if (name === "provide" || name === "provideContext") {
    const layers = isArrayLiteralExpression(source)
      ? source.elements
      : [source];

    if (
      project.checker
        .getTypeAtLocation(layers)
        .some((type) => typeProvides(project, type, service, diagnostic))
    ) {
      assert.equal(name, "provide", diagnostic);

      return stampLayer(project, flow, source, service, diagnostic);
    }

    return;
  }

  if (flow.symbolOf(source)?.id === service) {
    assert.ok(input, diagnostic);

    return {
      diagnostic,
      id: service,
      input,
      mode: name === "provideServiceEffect" ? "effect" : "value",
    };
  }
};

const stampProvision = (
  project: Project,
  flow: Flow,
  root: string,
  node: CallExpression,
  service: number,
  scopes: Map<Node, ServiceInstallation[]>
) => {
  const name = flow.symbolOf(node.expression)?.name;
  const [first, second, third] = node.arguments;

  if (
    !first ||
    !name ||
    ![
      "provide",
      "provideContext",
      "provideService",
      "provideServiceEffect",
    ].includes(name)
  ) {
    return;
  }

  const dataFirst = dataFirstProvision(project, name, node);

  if (dataFirst) {
    flow.dataFirstProvides.add(node);
  }

  const diagnosticAt = locationOf(root, node);
  const diagnostic = `G5 cannot resolve the effective ShipStamp installation: Effect.${name} at ${diagnosticAt.file}:${diagnosticAt.line}:${diagnosticAt.column}`;
  const source = dataFirst ? second : first;

  if (!source) {
    return;
  }

  const installation = stampInstallation(
    project,
    flow,
    name,
    source,
    dataFirst ? third : second,
    service,
    diagnostic
  );

  if (!installation) {
    return;
  }

  const targets = provisionTargets(flow, node);

  assert.ok(targets, diagnostic);

  for (const target of targets) {
    const current = scopes.get(target) ?? [];
    current.unshift(installation);
    scopes.set(target, current);
  }

  flow.stampInstallations.set(node, installation);
};

const writerRegistration = /\/workflow\/ship\/(?:office|office\/writers)\.ts$/u;
const writerModule = /\/workflow\/ship\/office\/writers\.ts$/u;

const stampKeyRole = (flow: Flow, node: Node, call: CallExpression) => {
  const symbol = flow.symbolOf(call.expression);

  if (!symbol) {
    return false;
  }

  if (
    ["provideService", "provideServiceEffect"].includes(symbol.name) &&
    declarationIn(symbol, effectModule)
  ) {
    return call.arguments[call.arguments.length === 3 ? 1 : 0] === node;
  }

  return (
    call.arguments[0] === node &&
    ((["effect", "succeed"].includes(symbol.name) &&
      declarationIn(symbol, layerModule)) ||
      (symbol.name === "service" && declarationIn(symbol, effectModule)) ||
      (symbol.name === "make" && declarationIn(symbol, contextModule)))
  );
};

const checkStampUse = (
  flow: Flow,
  root: string,
  node: Node,
  service: number
) => {
  if (
    !(isIdentifier(node) || isPropertyAccessExpression(node)) ||
    flow.symbolOf(node)?.id !== service ||
    typeOrExport(node)
  ) {
    return;
  }

  const { parent } = node;
  const at = locationOf(root, node);

  assert.ok(
    (isCallExpression(parent) && stampKeyRole(flow, node, parent)) ||
      (isClassDeclaration(parent) && parent.name === node) ||
      (isYieldExpression(parent) && parent.asteriskToken) ||
      (isPropertyAccessExpression(parent) &&
        (parent.name === node ||
          parent.name.text === "layer" ||
          (["use", "useSync", "context", "of"].includes(parent.name.text) &&
            isCallExpression(parent.parent) &&
            parent.parent.expression === parent))),
    `Unsupported G5 ShipStamp service reference at ${at.file}:${at.line}:${at.column}; cannot prove effective provisioning`
  );
};

const spineStep = (
  flow: Flow,
  node: CallExpression,
  office: Node | undefined
) => {
  const symbol = flow.symbolOf(node.expression);
  const [first, second] = node.arguments;

  if (
    writerModule.test(node.getSourceFile().fileName) ||
    (office &&
      node.getSourceFile() === office.getSourceFile() &&
      ancestry(node).includes(office))
  ) {
    if (
      symbol?.name === "createEffectActor" &&
      declarationIn(symbol, /\/@xstate\/effect\//u) &&
      first &&
      declarationIn(
        flow.symbolOf(first),
        /\/workflow\/ship\/machine\/machine\.ts$/u
      )
    ) {
      return 2;
    }

    if (
      symbol?.name === "register" &&
      declarationIn(symbol, /\/platform\/mailroom\.ts$/u)
    ) {
      return 1;
    }
  }

  if (
    office &&
    node.getSourceFile() === office.getSourceFile() &&
    declarationIn(symbol, writerModule) &&
    first &&
    second
  ) {
    const owners = ancestry(node);

    // The registering call is yielded; directDelivery is only built.
    if (owners.includes(office) && owners.some(isYieldExpression)) {
      return 0;
    }
  }
};

// shortcut: follow the registration/capture spine and direct Effect provision scopes; reject other Stamp installation shapes.
const installShipStamp = (
  project: Project,
  flow: Flow,
  files: readonly SemanticFile[],
  root: string
) => {
  const office = files
    .find(({ source }) => source.fileName.endsWith("/workflow/ship/office.ts"))
    ?.nodes.find(
      (node) =>
        isVariableDeclaration(node) &&
        flow.registered(flow.symbolOf(node.name))?.name === "registerShip"
    );

  const stamp = files
    .find(({ source }) =>
      source.fileName.endsWith("/workflow/ship/effect/stamp.ts")
    )
    ?.nodes.find(
      (node) =>
        isClassDeclaration(node) &&
        node.name &&
        flow.registered(flow.symbolOf(node.name))?.name === "ShipStamp"
    );

  const service =
    stamp && isClassDeclaration(stamp) && stamp.name
      ? flow.symbolOf(stamp.name)?.id
      : undefined;

  const { assembly, provided } = shipAssembly(flow, office);

  assert.ok(
    service !== undefined,
    "G5 cannot resolve the ShipStamp service key"
  );

  const missing = "G5 found no installed ShipStamp in shipCapabilities";
  const layerTypes = project.checker.getTypeAtLocation(assembly.arguments);

  assert.ok(
    layerTypes.some((type) => typeProvides(project, type, service, missing)),
    missing
  );

  const outer = stampLayer(
    project,
    flow,
    assembly,
    service,
    "G5 cannot resolve the effective ShipStamp installation in shipCapabilities"
  );

  flow.provideService(
    service,
    outer.input,
    outer.mode,
    undefined,
    outer.diagnostic
  );

  const scopes = new Map<Node, ServiceInstallation[]>();
  const spine = new Map<Node, number>();

  for (const { nodes } of files) {
    for (const node of nodes) {
      if (isCallExpression(node)) {
        const symbol = flow.symbolOf(node.expression);
        const step = spineStep(flow, node, office);

        if (step !== undefined) {
          spine.set(node, step);
        }

        if (node !== provided && declarationIn(symbol, effectModule)) {
          stampProvision(project, flow, root, node, service, scopes);
        }
      } else {
        checkStampUse(flow, root, node, service);
      }
    }
  }

  const effective = (site: Node) =>
    scopes.size
      ? ancestry(site)
          .toReversed()
          .flatMap((node) => scopes.get(node) ?? [])
      : [];

  const captured = [...spine]
    .toSorted(([, left], [, right]) => left - right)
    .flatMap(([site]) => effective(site));

  for (const [site, local] of scopes) {
    if (writerRegistration.test(site.getSourceFile().fileName)) {
      assert.ok(
        local.every((installation) => captured.includes(installation)),
        local[0]?.diagnostic ?? "G5 could not trace the writer's ShipStamp"
      );
    }
  }

  return { captured, effective };
};

const bindingTag = (flow: Flow, node: Node) => {
  const symbol = flow.symbolOf(node);

  return symbol && bindingTags.has(symbol.name) && flow.registered(symbol)
    ? symbol
    : undefined;
};

const checkBindingTagUse = (flow: Flow, node: Node) => {
  if (
    !(isIdentifier(node) || isPropertyAccessExpression(node)) ||
    !bindingTag(flow, node)
  ) {
    return;
  }

  const { parent } = node;
  assert.ok(
    isClassDeclaration(parent) ||
      typeOrExport(node) ||
      (isYieldExpression(parent) && parent.asteriskToken) ||
      effectCall(flow, parent, "provideService", effectModule) ||
      (isPropertyAccessExpression(parent) &&
        (parent.name === node ||
          (["use", "useSync", "of"].includes(parent.name.text) &&
            isCallExpression(parent.parent) &&
            parent.parent.expression === parent &&
            declarationIn(flow.symbolOf(parent), contextModule)))),
    "Unsupported G5 Binding service reference; cannot prove unique provisioning"
  );
};

const bindingFactory = (flow: Flow, site: CallExpression, name: string) => {
  const { parent } = site;

  if (
    !isYieldExpression(parent) ||
    !parent.asteriskToken ||
    !isVariableDeclaration(parent.parent)
  ) {
    return;
  }

  const block = parent.parent.parent.parent.parent;
  const owner = block.parent;

  if (
    isFunctionExpression(owner) &&
    owner.body === block &&
    effectCall(flow, owner.parent, "fnUntraced", effectModule) &&
    isVariableDeclaration(owner.parent.parent) &&
    flow.registered(flow.symbolOf(owner.parent.parent.name))?.name === name
  ) {
    return owner;
  }
};

const bindingHydrate = (flow: Flow, register: CallExpression) => {
  const [spec] = register.arguments;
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

  const actor =
    hydrate &&
    isPropertyAssignment(hydrate) &&
    isArrowFunction(hydrate.initializer)
      ? effectCall(
          flow,
          hydrate.initializer.body,
          "createEffectActor",
          /\/@xstate\/effect\//u
        )
      : undefined;

  const [machine] = actor?.arguments ?? [];
  assert.equal(
    machine && flow.registered(flow.symbolOf(machine))?.name,
    "bindingMachine",
    "G5 Binding registration must hydrate the resolved Binding machine"
  );
};

const registrationInput = (flow: Flow, call: CallExpression) => {
  const symbol = flow.symbolOf(call.expression);

  if (
    effectCall(flow, call, "provideService", effectModule) &&
    call.arguments.length === 3
  ) {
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
        effectCall(flow, step, "provideService", effectModule)?.arguments
          .length === 2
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
      effectCall(flow, parent, "provideService", effectModule)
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

const provisionReceiver = (flow: Flow, root: CallExpression) => {
  let site: Expression = root;

  for (let depth = 0; depth < 16 && isCallExpression(site); depth += 1) {
    const input = registrationInput(flow, site);

    if (!input) {
      return site;
    }

    site = input;
  }
};

// shortcut: trace standard provision wrappers on Binding's one registration and its forwarding hop.
const installBinding = (
  flow: Flow,
  tools: CallExpression | undefined,
  entrances: readonly CallExpression[],
  providers: readonly CallExpression[]
) => {
  const [entrance] = entrances;
  assert.ok(
    tools && entrance && entrances.length === 1,
    "Expected one G5 Binding entrance"
  );

  const forwarding = bindingFactory(flow, entrance, "reviewTools");
  const [first] = providers;
  const root = first && provisionRoot(flow, first);

  assert.ok(
    forwarding &&
      root &&
      providers.every((provider) => provisionRoot(flow, provider) === root),
    "Conflicting G5 Binding service installation"
  );

  const bindings = bindingFactory(flow, root, "bindings");

  const register = effectCall(
    flow,
    provisionReceiver(flow, root),
    "register",
    /\/platform\/mailroom\.ts$/u
  );

  assert.ok(
    bindings && register,
    "G5 Binding services must provision the Binding registration"
  );
  bindingHydrate(flow, register);

  const args = bindings.parameters.map(({ name }, i) => {
    const id = flow.symbolOf(name)?.id;
    const arg = entrance.arguments[i];
    const forwarded = arg && flow.symbolOf(arg)?.id;

    const target: Expression | undefined =
      tools.arguments[
        forwarding.parameters.findIndex(
          (parameter) => flow.symbolOf(parameter.name)?.id === forwarded
        )
      ];

    assert.ok(
      id !== undefined && forwarded !== undefined && target,
      "Unresolved G5 Binding provider argument"
    );

    return [id, target] as const;
  });

  const scope = flow.serviceScope(args);
  const installed = new Set<number>();

  for (const provider of providers) {
    const [tag, value] = provider.arguments.slice(
      provider.arguments.length === 3 ? 1 : 0
    );

    const service = tag && bindingTag(flow, tag);

    assert.ok(
      service && value && !installed.has(service.id),
      "Conflicting G5 Binding service installation"
    );
    installed.add(service.id);
    flow.provideService(service.id, value, "value", scope);
  }

  assert.equal(
    installed.size,
    bindingTags.size,
    "Missing G5 Binding service installation"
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
  const bindingEntrances: CallExpression[] = [];
  const bindingProviders: CallExpression[] = [];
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

      if (cap?.name === "reviewTools") {
        tools = node;
      } else if (cap?.name === "bindings") {
        bindingEntrances.push(node);
      }

      if (
        effectCall(flow, node, "provideService", effectModule) &&
        node.arguments.some((arg) => bindingTag(flow, arg))
      ) {
        bindingProviders.push(node);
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

  installBinding(flow, tools, bindingEntrances, bindingProviders);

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

  const stamp = installShipStamp(project, flow, files, root);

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
        remember(
          actorBody,
          caller,
          flow.readActor(actorBody, [
            ...(caller === "ship" ? stamp.captured : []),
            ...stamp.effective(actorBody),
          ]),
          undefined,
          true
        );
      }

      const site = outcome(node);

      if (site) {
        remember(
          site,
          caller,
          reached(
            flow.read(site, [
              ...(caller === "ship" ? stamp.captured : []),
              ...stamp
                .effective(site)
                .filter(
                  (install) =>
                    !stamp.captured.includes(install) || caller !== "ship"
                ),
            ])
          )
        );
      }
    }
  }

  return [...observations.values()];
};
