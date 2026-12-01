import assert from "node:assert/strict";
import path from "node:path";

import {
  isArrayLiteralExpression,
  isArrowFunction,
  isBindingElement,
  isBlock,
  isCallExpression,
  isConditionalExpression,
  isElementAccessExpression,
  isFunctionDeclaration,
  isFunctionExpression,
  isIdentifier,
  isMethodDeclaration,
  isObjectBindingPattern,
  isObjectLiteralExpression,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isReturnStatement,
  isShorthandPropertyAssignment,
  isSpreadAssignment,
  isStringLiteral,
  isVariableDeclaration,
  isYieldExpression,
} from "typescript/unstable/ast";
import type {
  BindingElement,
  BindingName,
  Expression,
  CallExpression,
  Node,
  ObjectLiteralExpression,
  ShorthandPropertyAssignment,
  ReturnStatement,
  YieldExpression,
} from "typescript/unstable/ast";
import { SymbolFlags } from "typescript/unstable/sync";
import type { Project, Symbol as TsSymbol } from "typescript/unstable/sync";

import {
  capabilityAnchors,
  familyOf,
  leafName,
  registeredCapability,
  resolveCapabilities,
} from "./architecture-semantic-capabilities.ts";
import type {
  Capability,
  Family,
  Mode,
} from "./architecture-semantic-capabilities.ts";
import { hasProvenHolder } from "./architecture-semantic-holder.ts";
import { declarationIn, walk } from "./architecture-semantic-project.ts";
import type { SemanticFile } from "./architecture-semantic-project.ts";

const effectDeclaration =
  /\/effect\/(?:dist|src)\/(?:Effect|Fiber|Deferred|Pipeable)\./iu;

// Inferred Stamp fields still point to the original factory after layer replacement.
const stampField = (symbol: TsSymbol, declaration: Node) =>
  (isPropertyAssignment(declaration) ||
    isShorthandPropertyAssignment(declaration)) &&
  declarationIn(symbol, /\/workflow\/ship\/effect\/stamp\.ts$/u);

const fiberDeclaration = /\/effect\/(?:dist|src)\/Fiber\./iu;
const functionDeclaration = /\/effect\/(?:dist|src)\/Function\./iu;

// Effect exports keywords such as `void` and `await` under internal underscored declarations.
const effectName = (symbol: TsSymbol) => symbol.name.replaceAll(/^_|_$/gu, "");

export interface Reach {
  readonly destination: Family;
  readonly mode: Mode;
  readonly operation: string;
  readonly seal?: string | undefined;
}

interface Value {
  readonly run?: readonly Reach[];
  readonly result?: Value;
  readonly fiber?: Value;
  readonly fields?: ReadonlyMap<string, Value>;
  readonly opaqueFields?: boolean;
  readonly items?: readonly Value[];
  readonly invoke?: (args: readonly Value[]) => Value;
  readonly key?: string;
}

export const empty: Value = {};
const runOf = (value: Value) => value.run ?? [];

const effect = (run: readonly Reach[], result: Value = empty): Value => ({
  result,
  run,
});

const combined = (left: Value, right: Value, result = left.result) =>
  effect([...runOf(left), ...runOf(right)], result);

const invokeCapability = (
  { destination, mode, name }: Capability,
  seal?: string
): Value => {
  const edge = { destination, operation: name };

  if (mode === "post") {
    const completion = effect([{ ...edge, mode: "wait" }]);

    return effect([{ ...edge, mode: "notify" }], {
      fields: new Map([
        ["afterHandled", completion],
        ["settled", completion],
      ]),
    });
  }

  return effect([
    mode === "door" ? { ...edge, mode: "wait", seal } : { ...edge, mode },
  ]);
};

export const apply = (fn: Value, args: readonly Value[]) =>
  fn.invoke?.(args) ?? empty;

const detached = (input: Value) =>
  effect(
    runOf(input).map((edge) =>
      edge.mode === "wait" ? { ...edge, mode: "notify" } : edge
    ),
    { fiber: input }
  );

const throughPipe = (input: Value, steps: readonly Value[]) => {
  let value = input;

  for (const step of steps) {
    const next = apply(step, [value]);

    // Unknown transforms do not prove that the input is discarded.
    if (next !== empty) {
      value = next;
    }
  }

  return value;
};

const forward = new Set([
  "asSome",
  "catch",
  "catchCause",
  "catchCauseIf",
  "catchIf",
  "catchTag",
  "catchTags",
  "exit",
  "mapError",
  "option",
  "orElseSucceed",
  "provideContext",
  "provideService",
  "timeout",
  "timeoutOption",
  "timeoutOrElse",
  "uninterruptible",
  "withSpan",
]);

export interface ServiceInstallation {
  readonly id: number;
  readonly input: Expression;
  readonly mode: "effect" | "value";
  readonly diagnostic: string;
}

const fiberOperation = (name: string, value: Value): Value => {
  if (name === "join") {
    return value.fiber ?? effect([]);
  }

  if (name === "await") {
    return effect(runOf(value.fiber ?? empty));
  }

  const fibers = value.items?.map((item) => item.fiber ?? empty) ?? [];

  return effect(
    fibers.flatMap(runOf),
    name === "joinAll"
      ? { items: fibers.map((fiber) => fiber.result ?? empty) }
      : empty
  );
};

const fiberOperations = new Set(["await", "awaitAll", "join", "joinAll"]);

const functionNode = (node: Node) =>
  isArrowFunction(node) ||
  isFunctionExpression(node) ||
  isFunctionDeclaration(node) ||
  isMethodDeclaration(node);

const isCallOrReference = (node: Node): node is Expression =>
  isPropertyAccessExpression(node) ||
  isIdentifier(node) ||
  isElementAccessExpression(node);

const bindingValue = (
  node: BindingElement,
  get: (node: Expression) => Value
) => {
  const { parent } = node.parent;
  const key = node.propertyName ?? node.name;

  if (
    key &&
    isVariableDeclaration(parent) &&
    parent.initializer &&
    (isIdentifier(key) || isStringLiteral(key))
  ) {
    return get(parent.initializer).fields?.get(key.text) ?? empty;
  }
};

const observedCallbacks = new Set(["map", "tap", "catchTag", "forEach"]);

// shortcut: trace Binding's tagged unions; update the case keys with those protocols.
const bindingCases = new Map([
  [
    "ValidatedBindingSchema",
    ["FreshBinding", "RecheckBinding", "ResumeBinding"],
  ],
  ["CommittedBindingSchema", ["LiveCommit", "RecoveredCommit"]],
  ["ShipNoticeSchema", ["KickoffNotice", "NoShipNotice", "RecheckNotice"]],
  [
    "IntentRecoverySchema",
    [
      "DiscardLostTakeover",
      "KeepPriorCustodyConflict",
      "RemoveUncommittedProposal",
      "ResumeCommittedBinding",
    ],
  ],
]);

const flowDepth = 45;

const mergeBranches = (values: readonly Value[], depth = 0): Value => {
  const known = values.filter((value) => value !== empty);
  const [first = empty] = known;

  if (known.length < 2) {
    return first;
  }

  assert.ok(depth < flowDepth, "G5 branch result exceeds the flow bound");

  const results = known.flatMap(({ result }) => (result ? [result] : []));
  const fibers = known.flatMap(({ fiber }) => (fiber ? [fiber] : []));
  const items = known.flatMap((value) => (value.items ? [value.items] : []));
  const callables = known.filter(({ invoke }) => invoke);

  const keys = new Set(
    known.flatMap(({ fields }) => [...(fields?.keys() ?? [])])
  );

  const merged: { -readonly [K in keyof Value]: Value[K] } = {};

  if (known.some(({ run }) => run !== undefined)) {
    merged.run = known.flatMap(runOf);
  }

  if (results.length) {
    merged.result = mergeBranches(results, depth + 1);
  }

  if (fibers.length) {
    merged.fiber = mergeBranches(fibers, depth + 1);
  }

  if (items.length) {
    merged.items = Array.from(
      { length: Math.max(...items.map((group) => group.length)) },
      (_, i) =>
        mergeBranches(
          items.map((group) => group[i] ?? empty),
          depth + 1
        )
    );
  }

  if (callables.length) {
    merged.invoke = (args) =>
      mergeBranches(callables.map((branch) => apply(branch, args)));
  }

  if (first.key && values.every(({ key }) => key === first.key)) {
    merged.key = first.key;
  }

  if (known.some(({ opaqueFields }) => opaqueFields)) {
    merged.opaqueFields = true;
  }

  if (keys.size) {
    merged.fields = new Map(
      keys
        .values()
        .filter((key) =>
          known.every(
            ({ fields, opaqueFields }) => !opaqueFields || fields?.has(key)
          )
        )
        .map((key) => [
          key,
          mergeBranches(
            known.map(({ fields }) => fields?.get(key) ?? empty),
            depth + 1
          ),
        ])
    );
  }

  return merged;
};

const branchHandler = (handlers: Value, key: string) => {
  const handler = handlers.fields?.get(key);

  assert.ok(
    handler?.invoke || !handlers.opaqueFields,
    `G5 cannot resolve match handler ${key} after an opaque spread`
  );

  return handler ?? empty;
};

const effectReference = (symbol: TsSymbol | undefined): Value | undefined => {
  if (!symbol) {
    return undefined;
  }

  const name = effectName(symbol);

  if (declarationIn(symbol, fiberDeclaration) && fiberOperations.has(name)) {
    return { invoke: ([left = empty]) => fiberOperation(name, left) };
  }

  if (name === "pipe" && declarationIn(symbol, functionDeclaration)) {
    return { invoke: ([left = empty, ...steps]) => throughPipe(left, steps) };
  }

  if (!declarationIn(symbol, effectDeclaration)) {
    return undefined;
  }

  if (name === "void") {
    return effect([]);
  }

  if (name === "asVoid" || name === "ignore") {
    return { invoke: ([left = empty]) => effect(runOf(left)) };
  }

  return forward.has(name) ? { invoke: ([left = empty]) => left } : undefined;
};

const referenceSymbols = (project: Project, files: readonly SemanticFile[]) => {
  const references = files.flatMap(({ nodes }) =>
    nodes.filter(isCallOrReference)
  );

  const results = project.checker.getSymbolAtLocation(
    references.map((node) =>
      isPropertyAccessExpression(node) ? node.name : node
    )
  );

  const symbols = new Map<Node, TsSymbol>();
  const aliases = new Map<number, TsSymbol>();

  for (const [i, node] of references.entries()) {
    const symbol = results[i];

    if (symbol) {
      if (symbol.flags === SymbolFlags.Alias) {
        const resolved =
          aliases.get(symbol.id) ?? project.checker.getAliasedSymbol(symbol);

        aliases.set(symbol.id, resolved);
        symbols.set(node, resolved);
      } else {
        symbols.set(node, symbol);
      }
    }
  }

  const mapped = references.filter((ref) => leafName(ref) === "mutate");
  const mappedTypes = project.checker.getTypeAtLocation(mapped);

  for (const [i, ref] of mapped.entries()) {
    const typeSymbol = mappedTypes[i]?.getSymbol();

    if (typeSymbol?.name === "Mutate") {
      symbols.set(ref, typeSymbol);
    }
  }

  return symbols;
};

const evaluator = (
  project: Project,
  root: string,
  files: readonly SemanticFile[],
  rules: FlowRules,
  anchors: typeof capabilityAnchors
) => {
  const operations = resolveCapabilities(project, root, files, anchors);
  const symbols = referenceSymbols(project, files);
  const symbolOf = (node: Node) => symbols.get(node);

  // Cache declaration identity only; evaluated values depend on the stack and installed providers.
  const registrations = new WeakMap<
    TsSymbol,
    ReturnType<typeof registeredCapability> | null
  >();

  const registered = (symbol: TsSymbol | undefined) => {
    if (!symbol) {
      return;
    }

    let capability = registrations.get(symbol);

    if (capability === undefined) {
      capability = registeredCapability(symbol, operations) ?? null;
      registrations.set(symbol, capability);
    }

    return capability ?? undefined;
  };

  const matchCases = (callee: Expression) => {
    if (
      isPropertyAccessExpression(callee) &&
      callee.name.text === "match" &&
      declarationIn(symbolOf(callee), /\/effect\/(?:dist|src)\/Schema\./iu)
    ) {
      const schema = registered(symbolOf(callee.expression));

      return schema?.destination === "binding"
        ? bindingCases.get(schema.name)
        : undefined;
    }
  };

  const matchBinding = (
    node: CallExpression,
    get: (arg: Expression | undefined) => Value
  ): Value | undefined => {
    const cases = matchCases(node.expression);

    if (!cases) {
      return;
    }

    const [first, second] = node.arguments;

    const match = (input: Value, handlers: Value) =>
      mergeBranches(
        cases.map((key) => apply(branchHandler(handlers, key), [input]))
      );

    return second
      ? match(get(first), get(second))
      : { invoke: ([input = empty]) => match(input, get(first)) };
  };

  const hasInlineDoor = hasProvenHolder(files, symbolOf);

  const holdsDoor = (symbol: TsSymbol | undefined) =>
    hasInlineDoor && registered(symbol)?.name === "behindInnerDoor";

  const recoversBinding = (symbol: TsSymbol) => {
    const capability = registered(symbol);

    return (
      capability?.name === "recover" && capability.destination === "binding"
    );
  };

  const local = new Set(
    files.map(({ source }) => source.fileName.toLowerCase())
  );

  const families = new Map(
    files.map(({ source }) => [
      source.fileName,
      familyOf(path.relative(root, source.fileName)),
    ])
  );

  // A local Office operation keeps its family when its function travels to a different caller.
  const operationOf = (
    site: Expression,
    capability: ReturnType<typeof registered>
  ): Capability | undefined => {
    if (!capability || capability.mode === "adapter") {
      return undefined;
    }

    const { destination, mode, name } = capability;

    return {
      destination:
        destination === "local"
          ? (families.get(site.getSourceFile().fileName) ?? "external")
          : destination,
      mode,
      name,
    };
  };

  const declarations = new Map<number, Node | undefined>();

  const declarationOf = (symbol: TsSymbol) => {
    if (!declarations.has(symbol.id)) {
      const handle = symbol.valueDeclaration ?? symbol.declarations[0];
      declarations.set(
        symbol.id,
        handle && local.has(handle.path.toLowerCase())
          ? handle.resolve()
          : undefined
      );
    }

    return declarations.get(symbol.id);
  };

  const wired = new Map<number, Expression>();
  const ports = new Map<string, Expression>();
  const providedServices = new Map<number, Value>();
  const stampInstallations = new Map<CallExpression, ServiceInstallation>();
  const dataFirstProvides = new Set<CallExpression>();
  const shortHands = new Map<Node, TsSymbol | undefined>();

  const stepsByBody = new WeakMap<
    Node,
    readonly (YieldExpression | ReturnStatement)[]
  >();

  const stepsOf = (body: Node) => {
    const cached = stepsByBody.get(body);

    if (cached) {
      return cached;
    }

    const steps = [...rules.functionSteps(body)];
    stepsByBody.set(body, steps);

    return steps;
  };

  const serviceReceiver = (callee: Expression) => {
    const receiver = isPropertyAccessExpression(callee)
      ? symbolOf(callee.expression)
      : undefined;

    return (receiver && providedServices.get(receiver.id)) ?? empty;
  };

  const shorthand = (node: ShorthandPropertyAssignment) => {
    if (!shortHands.has(node)) {
      shortHands.set(
        node,
        project.checker.getShorthandAssignmentValueSymbol(node)
      );
    }

    return shortHands.get(node);
  };

  const bind = (name: BindingName, value: Value, scope: Map<number, Value>) => {
    if (isIdentifier(name)) {
      const id = symbolOf(name)?.id;

      if (id !== undefined) {
        scope.set(id, value === empty ? { key: String(id) } : value);
      }
    } else if (isObjectBindingPattern(name)) {
      for (const element of name.elements) {
        const { name: target, propertyName } = element;
        const key = propertyName ?? target;

        if (target && key && (isIdentifier(key) || isStringLiteral(key))) {
          bind(target, value.fields?.get(key.text) ?? empty, scope);
        }
      }
    }
  };

  const serviceValue = (
    built: Value,
    mode: ServiceInstallation["mode"],
    diagnostic?: string
  ) => {
    const value = mode === "effect" ? (built.result ?? empty) : built;
    assert.ok(
      !diagnostic ||
        (value.fields?.get("stamped")?.invoke &&
          value.fields.get("stampOf")?.invoke),
      diagnostic ?? "G5 could not resolve installed service"
    );

    return value;
  };

  const withService = (
    { id, input, mode, diagnostic }: ServiceInstallation,
    get: (input: Expression) => Value,
    run: () => Value,
    observeBuild = true
  ): Value => {
    const built = get(input);
    const previous = providedServices.get(id);
    providedServices.set(id, serviceValue(built, mode, diagnostic));

    try {
      const result = run();

      return observeBuild && mode === "effect" && runOf(built).length
        ? combined(built, result, result.result)
        : result;
    } finally {
      if (previous) {
        providedServices.set(id, previous);
      } else {
        providedServices.delete(id);
      }
    }
  };

  const pipeSteps = (
    start: () => Value,
    args: readonly Expression[],
    get: (node: Expression) => Value
  ): Value => {
    const index = args.findLastIndex(
      (step) => isCallExpression(step) && stampInstallations.has(step)
    );

    const stage = args[index];

    const installation =
      stage && isCallExpression(stage) && stampInstallations.get(stage);

    return installation
      ? throughPipe(
          withService(installation, get, () =>
            pipeSteps(start, args.slice(0, index), get)
          ),
          args.slice(index + 1).map(get)
        )
      : throughPipe(start(), args.map(get));
  };

  const contextUse = (
    node: CallExpression,
    symbol: TsSymbol | undefined,
    get: (node: Expression) => Value
  ) => {
    const [first] = node.arguments;

    if (
      !first ||
      !declarationIn(symbol, /\/effect\/(?:dist|src)\/Context\./iu)
    ) {
      return;
    }

    if (symbol?.name === "of") {
      return get(first);
    }

    if (symbol?.name === "use" || symbol?.name === "useSync") {
      const result = apply(get(first), [serviceReceiver(node.expression)]);

      return symbol.name === "useSync" ? effect([], result) : result;
    }
  };

  const engine = {
    adapter(
      node: CallExpression,
      symbol: TsSymbol | undefined,
      get: (node: Expression | undefined) => Value
    ): Value | undefined {
      const callee = node.expression;
      const name = leafName(callee);
      const [first, second] = node.arguments;

      if (holdsDoor(symbol)) {
        const held = get(first).key;

        return effect(
          runOf(get(second)).map((edge) =>
            edge.operation === "mutate" && held && edge.seal === held
              ? { ...edge, mode: "inline" }
              : edge
          )
        );
      }

      if (registered(symbol)?.name === "detach") {
        return detached(get(first));
      }

      if (symbol && declarationIn(symbol, effectDeclaration)) {
        return engine.effectCall(effectName(symbol), symbol, node, get);
      }

      if (name === "pipe" && declarationIn(symbol, functionDeclaration)) {
        const [, ...steps] = node.arguments;

        return pipeSteps(() => get(first), steps, get);
      }

      if (
        name === "match" &&
        declarationIn(symbol, /\/effect\/(?:dist|src)\/Option\./iu)
      ) {
        const branches = (input: Value, alternatives: Value) =>
          mergeBranches([
            apply(branchHandler(alternatives, "onSome"), [input]),
            apply(branchHandler(alternatives, "onNone"), []),
          ]);

        return second
          ? branches(get(first), get(second))
          : {
              invoke: ([input = empty]) => branches(input, get(first)),
            };
      }

      if (isCallExpression(callee)) {
        const decorator = symbolOf(callee.expression);

        if (
          decorator?.name === "fn" &&
          declarationIn(decorator, effectDeclaration)
        ) {
          return get(first);
        }

        if (
          decorator?.name === "discriminatorsExhaustive" &&
          declarationIn(decorator, /\/effect\/(?:dist|src)\/Match\./iu)
        ) {
          const branches = get(first).fields;

          return {
            invoke: () => ({
              invoke: () =>
                effect(
                  [...(branches?.values() ?? [])].flatMap((branch) =>
                    runOf(apply(branch, []))
                  )
                ),
            }),
          };
        }
      }

      return contextUse(node, symbol, get);
    },

    call(
      node: CallExpression,
      scope: Map<number, Value>,
      stack: Set<Node>
    ): Value {
      const callee = node.expression;

      const get = (arg: Expression | undefined) =>
        arg ? engine.read(arg, scope, stack) : empty;

      const symbol = symbolOf(callee);
      const capability = registered(symbol);
      const cap = operationOf(callee, capability);

      if (cap) {
        return invokeCapability(
          cap,
          cap.mode === "door" ? get(node.arguments[0]).key : undefined
        );
      }

      const port = rules.portOf(capability);

      if (port) {
        const target = ports.get(port);

        return target ? apply(get(target), node.arguments.map(get)) : empty;
      }

      const adapted =
        matchBinding(node, get) ?? engine.adapter(node, symbol, get);

      if (adapted) {
        return adapted;
      }

      const fn = get(callee);

      return fn.invoke ? apply(fn, node.arguments.map(get)) : empty;
    },

    callable(
      node: Node,
      captured: Map<number, Value>,
      stack: Set<Node>
    ): Value {
      return {
        invoke(args) {
          if (!functionNode(node) || !node.body || stack.has(node)) {
            return empty;
          }

          const scope = new Map(captured);

          for (const [i, parameter] of node.parameters.entries()) {
            bind(parameter.name, args[i] ?? empty, scope);
          }

          if (!isBlock(node.body)) {
            return engine.read(node.body, scope, stack);
          }

          stack.add(node);

          try {
            const run: Reach[] = [];
            let result: Value | undefined;

            for (const step of stepsOf(node.body)) {
              if (!step.expression) {
                continue;
              }

              const value = engine.read(step.expression, scope, stack);

              if (isYieldExpression(step)) {
                run.push(...runOf(value));
              } else {
                result = value;
              }
            }

            return node.asteriskToken ? effect(run, result) : (result ?? empty);
          } finally {
            stack.delete(node);
          }
        },
      };
    },

    effectCall(
      name: string,
      symbol: TsSymbol | undefined,
      node: CallExpression,
      get: (node: Expression | undefined) => Value
    ): Value {
      const [first] = node.arguments;

      if (name === "pipe" && isPropertyAccessExpression(node.expression)) {
        const receiver = node.expression.expression;

        return pipeSteps(() => get(receiver), node.arguments, get);
      }

      const installation = stampInstallations.get(node);

      if (installation && dataFirstProvides.has(node)) {
        return withService(installation, get, () => get(first));
      }

      if (name === "provide") {
        return dataFirstProvides.has(node)
          ? get(first)
          : { invoke: ([left = empty]) => left };
      }

      if (name === "service") {
        return get(first);
      }

      if (
        declarationIn(symbol, fiberDeclaration) &&
        fiberOperations.has(name)
      ) {
        return fiberOperation(name, get(first));
      }

      if (name === "await" && first) {
        const id = symbolOf(first)?.id;
        const callback = id === undefined ? undefined : wired.get(id);

        if (callback) {
          return effect([], get(callback));
        }
      }

      return rules.combinator(name, get, node.expression, node.arguments);
    },

    evaluate(
      node: Expression,
      scope: Map<number, Value>,
      stack: Set<Node>
    ): Value {
      const get = (expression: Expression) =>
        engine.read(expression, scope, stack);

      if (isParenthesizedExpression(node)) {
        return get(node.expression);
      }

      if (isYieldExpression(node) && node.expression) {
        return get(node.expression).result ?? empty;
      }

      if (isConditionalExpression(node)) {
        return mergeBranches([get(node.whenTrue), get(node.whenFalse)]);
      }

      if (isObjectLiteralExpression(node)) {
        return engine.object(node, scope, stack);
      }

      if (isArrayLiteralExpression(node)) {
        return { items: node.elements.map(get) };
      }

      if (functionNode(node)) {
        return engine.callable(node, scope, stack);
      }

      if (isCallExpression(node)) {
        return engine.call(node, scope, stack);
      }

      return engine.reference(node, scope, stack);
    },

    object(
      node: ObjectLiteralExpression,
      scope: Map<number, Value>,
      stack: Set<Node>
    ): Value {
      const fields = new Map<string, Value>();
      let opaqueFields = false;

      for (const field of node.properties) {
        if (isSpreadAssignment(field)) {
          const spread = engine.read(field.expression, scope, stack);

          if (!spread.fields || spread.opaqueFields) {
            fields.clear();
            opaqueFields = true;
          }

          for (const [key, value] of spread.fields ?? []) {
            fields.set(key, value);
          }

          continue;
        }

        if (
          isMethodDeclaration(field) &&
          (isIdentifier(field.name) || isStringLiteral(field.name))
        ) {
          fields.set(field.name.text, engine.callable(field, scope, stack));
        }

        if (
          isPropertyAssignment(field) &&
          (isIdentifier(field.name) || isStringLiteral(field.name))
        ) {
          fields.set(
            field.name.text,
            engine.read(field.initializer, scope, stack)
          );
        }

        if (isShorthandPropertyAssignment(field) && isIdentifier(field.name)) {
          const symbol = shorthand(field);

          fields.set(
            field.name.text,
            symbol ? engine.resolve(symbol, scope, stack) : empty
          );
        }
      }

      return { fields, opaqueFields };
    },

    read(
      node: Expression,
      scope = new Map<number, Value>(),
      stack = new Set<Node>()
    ): Value {
      // shortcut: bounded local flow; replace with summary iteration if a registered route exceeds this depth.
      if (stack.has(node) || stack.size >= flowDepth) {
        return empty;
      }

      stack.add(node);

      try {
        return engine.evaluate(node, scope, stack);
      } finally {
        stack.delete(node);
      }
    },

    reference(
      node: Expression,
      scope: Map<number, Value>,
      stack: Set<Node>
    ): Value {
      const symbol = symbolOf(node);
      const builtin = effectReference(symbol);

      if (builtin) {
        return builtin;
      }

      const cap = operationOf(node, registered(symbol));

      if (cap) {
        return { invoke: ([target]) => invokeCapability(cap, target?.key) };
      }

      const value = symbol ? engine.resolve(symbol, scope, stack) : empty;

      if (
        value.invoke ||
        value.run ||
        value.fields ||
        value.fiber ||
        value.items
      ) {
        return value;
      }

      if (isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
        const member = isPropertyAccessExpression(node)
          ? node.name
          : node.argumentExpression;

        if (isIdentifier(member) || isStringLiteral(member)) {
          const field = engine
            .read(node.expression, scope, stack)
            .fields?.get(member.text);

          if (field) {
            return field;
          }

          const receiver = symbolOf(node.expression);

          const parentKey =
            receiver && (scope.get(receiver.id)?.key ?? String(receiver.id));

          if (parentKey) {
            return { key: `${parentKey}.${member.text}` };
          }
        }
      }

      return value;
    },

    resolve(
      symbol: TsSymbol,
      scope: Map<number, Value>,
      stack: Set<Node>
    ): Value {
      const bound = scope.get(symbol.id);

      if (bound) {
        return bound;
      }

      if (recoversBinding(symbol)) {
        return effect([
          { destination: "binding", mode: "wait", operation: "recover" },
        ]);
      }

      const provided = providedServices.get(symbol.id);

      if (provided) {
        return effect([], provided);
      }

      const node = declarationOf(symbol);

      if (!node) {
        return empty;
      }

      if (isVariableDeclaration(node) && node.initializer) {
        return engine.read(node.initializer, scope, stack);
      }

      if (isBindingElement(node)) {
        return (
          bindingValue(node, (input) => engine.read(input, scope, stack)) ?? {
            key: String(symbol.id),
          }
        );
      }

      if (stampField(symbol, node)) {
        return empty;
      }

      if (isPropertyAssignment(node)) {
        return engine.read(node.initializer, scope, stack);
      }

      if (isShorthandPropertyAssignment(node)) {
        const pointed = shorthand(node);

        return pointed && pointed.id !== symbol.id
          ? engine.resolve(pointed, scope, stack)
          : empty;
      }

      return functionNode(node)
        ? engine.callable(node, scope, stack)
        : { key: String(symbol.id) };
    },
  };

  for (const { nodes } of files) {
    for (const node of nodes) {
      if (isCallExpression(node)) {
        const [first, second] = node.arguments;
        const symbol = symbolOf(node.expression);

        if (
          symbol?.name === "succeed" &&
          first &&
          second &&
          declarationIn(symbol, /\/effect\/(?:dist|src)\/Deferred\./iu)
        ) {
          const id = symbolOf(first)?.id;

          if (id !== undefined && functionNode(second)) {
            wired.set(id, second);
          }
        }
      }
    }
  }

  const read = (
    site: Expression,
    installations: readonly ServiceInstallation[] = [],
    invoke = false
  ) => {
    for (let owner = site.parent; owner; owner = owner.parent) {
      if (
        isPropertyAssignment(owner) &&
        isObjectLiteralExpression(owner.parent) &&
        isCallExpression(owner.parent.parent)
      ) {
        const matcher = owner.parent.parent;
        const cases = matchCases(matcher.expression);

        if (
          cases &&
          owner.parent === (matcher.arguments[1] ?? matcher.arguments[0]) &&
          (isIdentifier(owner.name) || isStringLiteral(owner.name)) &&
          !cases.includes(owner.name.text)
        ) {
          return empty;
        }
      }

      if (functionNode(owner) && isCallExpression(owner.parent)) {
        const symbol = symbolOf(owner.parent.expression);

        // These callbacks run only through their operator, not when the Effect is built.
        if (
          symbol &&
          observedCallbacks.has(symbol.name) &&
          declarationIn(symbol, effectDeclaration)
        ) {
          return empty;
        }
      }
    }

    const evaluate = (index: number): Value => {
      const installation = installations[index];

      if (installation) {
        return withService(
          installation,
          (input) => engine.read(input),
          () => evaluate(index + 1),
          false
        );
      }

      const value = engine.read(site);

      return invoke ? combined(value, apply(value, [])) : value;
    };

    return evaluate(0);
  };

  const serviceScope = (args: readonly (readonly [number, Expression])[]) =>
    new Map(args.map(([id, arg]) => [id, engine.read(arg)]));

  const provideService = (
    id: number,
    input: Expression,
    mode: "effect" | "value",
    scope?: Map<number, Value>,
    diagnostic?: string
  ) => {
    providedServices.set(
      id,
      serviceValue(engine.read(input, scope), mode, diagnostic)
    );
  };

  return {
    dataFirstProvides,
    ports,
    provideService,
    read,
    readActor: (
      site: Expression,
      installations: readonly ServiceInstallation[]
    ) => runOf(read(site, installations, true)),
    registered,
    serviceScope,
    stampInstallations,
    symbolOf,
  };
};

const portOf = (capability: ReturnType<typeof registeredCapability>) => {
  if (!capability) {
    return;
  }

  const { destination, name } = capability;

  if (
    destination === "station" &&
    ["apply", "gap", "hear", "missed"].includes(name)
  ) {
    return `station.${name}`;
  }

  if (name === "close" && destination === "review") {
    return "review.clearMarker";
  }
};

const functionSteps = function* functionSteps(
  body: Node
): Generator<YieldExpression | ReturnStatement> {
  for (const node of walk(body)) {
    if (!isReturnStatement(node) && !isYieldExpression(node)) {
      continue;
    }

    let { parent } = node;

    while (parent !== body && !functionNode(parent)) {
      ({ parent } = parent);
    }

    if (parent === body) {
      yield node;
    }
  }
};

const dualEffect = (
  [first, second]: readonly Expression[],
  get: (node: Expression | undefined) => Value,
  combine: (left: Value, right: Value) => Value
): Value =>
  second
    ? combine(get(first), get(second))
    : { invoke: ([left = empty]) => combine(left, get(first)) };

const invokeOrValue = (next: Value, input: Value = empty) =>
  next.invoke ? apply(next, [input]) : next;

const race = (left: Value, right: Value) =>
  combined(left, right, left.result ?? right.result);

const allEffects = ({ items, fields }: Value) => {
  if (items) {
    return effect(items.flatMap(runOf), {
      items: items.map(({ result }) => result ?? empty),
    });
  }

  const entries = [...(fields ?? [])];

  return effect(
    entries.flatMap(([, value]) => runOf(value)),
    {
      fields: new Map(
        entries.map(([key, value]) => [key, value.result ?? empty])
      ),
    }
  );
};

const catchTag = (
  [first, second, third, fourth]: readonly Expression[],
  get: (node: Expression | undefined) => Value
): Value => {
  const handle = (input: Value, handler: Value, other: Value) => {
    const failed = invokeOrValue(handler);
    const fallback = invokeOrValue(other);

    const result = [input.result, failed.result, fallback.result].find(
      (value) => value !== undefined && value !== empty
    );

    return effect(
      [...runOf(input), ...runOf(failed), ...runOf(fallback)],
      result
    );
  };

  const secondValue = get(second);

  return third && (fourth || !secondValue.invoke)
    ? handle(get(first), get(third), get(fourth))
    : { invoke: ([input = empty]) => handle(input, secondValue, get(third)) };
};

const sequenceEffects = (
  name: string,
  get: (node: Expression | undefined) => Value,
  args: readonly Expression[]
): Value | undefined => {
  if (name === "forkIn") {
    const [first, scope] = args;

    return scope
      ? detached(get(first))
      : { invoke: ([input = empty]) => detached(input) };
  }

  if (name === "as") {
    return dualEffect(args, get, (left, result) => effect(runOf(left), result));
  }

  if (name === "flatMap" || name === "andThen") {
    return dualEffect(args, get, (left, next) => {
      const right = invokeOrValue(next, left.result);

      return combined(left, right, right.result ?? empty);
    });
  }

  if (name === "map") {
    return dualEffect(args, get, (left, mapper) =>
      effect(runOf(left), apply(mapper, [left.result ?? empty]))
    );
  }

  if (name === "tap") {
    return dualEffect(args, get, (left, next) =>
      combined(left, invokeOrValue(next, left.result))
    );
  }

  if (name === "ensuring") {
    return dualEffect(args, get, (left, finalizer) =>
      combined(left, finalizer)
    );
  }

  if (name === "catchTag") {
    return catchTag(args, get);
  }
};

const combinator = (
  name: string,
  get: (node: Expression | undefined) => Value,
  callee: Expression,
  args: readonly Expression[]
): Value => {
  const [first, second] = args;

  if (name === "pipe" && isPropertyAccessExpression(callee)) {
    return throughPipe(get(callee.expression), args.map(get));
  }

  if (name === "gen" || name === "suspend") {
    return apply(get(first), []);
  }

  if (name === "fnUntraced") {
    return get(first);
  }

  if (name === "forkDetach") {
    const input = get(first);

    return input.run === undefined
      ? { invoke: ([left = empty]) => detached(left) }
      : detached(input);
  }

  if (name === "succeed") {
    return effect([], get(first));
  }

  if (name === "asVoid") {
    return effect(runOf(get(first)));
  }

  if (name === "ignore") {
    const input = get(first);

    return input.run === undefined
      ? { invoke: ([left = empty]) => effect(runOf(left)) }
      : effect(runOf(input));
  }

  if (name === "race" || name === "raceFirst") {
    const input = get(first);

    return {
      ...(second ? race(input, get(second)) : empty),
      invoke: ([left = empty]) => race(left, input),
    };
  }

  if (name === "all") {
    return allEffects(get(first));
  }

  if (name === "forEach" && second) {
    return effect(runOf(apply(get(second), [])));
  }

  if (forward.has(name)) {
    const value = get(first);

    return { ...value, invoke: ([left = empty]) => left };
  }

  return sequenceEffects(name, get, args) ?? empty;
};

export const reached = (value: Value) => runOf(value);

interface FlowRules {
  readonly combinator: typeof combinator;
  readonly functionSteps: typeof functionSteps;
  readonly portOf: typeof portOf;
}

export const analyzeFlow = (
  project: Project,
  root: string,
  files: readonly SemanticFile[],
  anchors = capabilityAnchors
) =>
  evaluator(
    project,
    root,
    files,
    { combinator, functionSteps, portOf },
    anchors
  );
