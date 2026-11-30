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
  isIfStatement,
  isMethodDeclaration,
  isObjectLiteralExpression,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isReturnStatement,
  isShorthandPropertyAssignment,
  isStringLiteral,
  isVariableDeclaration,
  isYieldExpression,
} from "typescript/unstable/ast";
import type {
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
  familyOf,
  leafName,
  operation,
} from "./architecture-semantic-capabilities.ts";
import type { Family, Mode } from "./architecture-semantic-capabilities.ts";
import { declarationIn, walk } from "./architecture-semantic-project.ts";
import type { SemanticFile } from "./architecture-semantic-project.ts";

const effectDeclaration =
  /\/effect\/(?:dist|src)\/(?:Effect|Fiber|Deferred|Pipeable)\./iu;

const mailroom = /\/platform\/mailroom\.ts$/u;

export interface Reach {
  readonly destination: Family;
  readonly mode: Mode;
  readonly operation: string;
  readonly seal?: string | undefined;
}

interface Value {
  readonly run?: readonly Reach[];
  readonly result?: Value;
  readonly fiber?: readonly Reach[];
  readonly fields?: ReadonlyMap<string, Value>;
  readonly invoke?: (args: readonly Value[]) => Value;
  readonly key?: string;
}

export const empty: Value = {};
const runOf = (value: Value) => value.run ?? [];

const effect = (run: readonly Reach[], result: Value = empty): Value => ({
  result,
  run,
});

export const apply = (fn: Value, args: readonly Value[]) =>
  fn.invoke?.(args) ?? empty;

const detached = (run: readonly Reach[]) =>
  effect(
    run.map((edge) =>
      edge.mode === "wait" ? { ...edge, mode: "notify" } : edge
    ),
    { fiber: run }
  );

const forward = new Set([
  "as",
  "asSome",
  "catch",
  "catchCause",
  "catchCauseIf",
  "catchIf",
  "catchTags",
  "exit",
  "ignore",
  "map",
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

const functionNode = (node: Node) =>
  isArrowFunction(node) ||
  isFunctionExpression(node) ||
  isFunctionDeclaration(node) ||
  isMethodDeclaration(node);

const isCallOrReference = (node: Node): node is Expression =>
  isPropertyAccessExpression(node) ||
  isIdentifier(node) ||
  isElementAccessExpression(node);

const effectReference = (symbol: TsSymbol | undefined): Value | undefined => {
  if (!symbol || !declarationIn(symbol, effectDeclaration)) {
    return undefined;
  }

  if (symbol.name === "join") {
    return { invoke: ([left = empty]) => effect(left.fiber ?? []) };
  }

  if (symbol.name === "asVoid") {
    return { invoke: ([left = empty]) => effect(runOf(left)) };
  }

  return forward.has(symbol.name)
    ? { invoke: ([left = empty]) => left }
    : undefined;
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

    if (
      typeSymbol?.name === "Mutate" &&
      declarationIn(typeSymbol, /\/seal\/sessions\.ts$/u)
    ) {
      symbols.set(ref, typeSymbol);
    }
  }

  return symbols;
};

const hasHolderGuard = (
  files: readonly SemanticFile[],
  symbols: ReadonlyMap<Node, TsSymbol>
) =>
  files.some(
    ({ source, nodes }) =>
      source.fileName.endsWith("/workflow/review/bureau.ts") &&
      nodes.some(
        (node) =>
          isIfStatement(node) &&
          isCallExpression(node.expression) &&
          symbols.get(node.expression.expression)?.name === "holds" &&
          declarationIn(
            symbols.get(node.expression.expression),
            /\/workflow\/review\/logic\.ts$/u
          )
      )
  );

const evaluator = (
  project: Project,
  root: string,
  files: readonly SemanticFile[],
  rules: FlowRules
) => {
  const symbols = referenceSymbols(project, files);
  const symbolOf = (node: Node) => symbols.get(node);
  const hasInlineDoor = hasHolderGuard(files, symbols);

  const holdsDoor = (name: string | undefined, symbol: TsSymbol | undefined) =>
    hasInlineDoor &&
    name === "behindInnerDoor" &&
    declarationIn(symbol, /\/workflow\/review\/logic\.ts$/u);

  const local = new Set(
    files.map(({ source }) => source.fileName.toLowerCase())
  );

  const families = new Map(
    files.map(({ source }) => [
      source.fileName,
      familyOf(path.relative(root, source.fileName)),
    ])
  );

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
  const shortHands = new Map<Node, TsSymbol | undefined>();

  const shorthand = (node: ShorthandPropertyAssignment) => {
    if (!shortHands.has(node)) {
      shortHands.set(
        node,
        project.checker.getShorthandAssignmentValueSymbol(node)
      );
    }

    return shortHands.get(node);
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

      if (holdsDoor(name, symbol)) {
        const held = get(first).key;

        return effect(
          runOf(get(second)).map((edge) =>
            edge.operation === "mutate" && held && edge.seal === held
              ? { ...edge, mode: "inline" }
              : edge
          )
        );
      }

      if (name === "detach" && declarationIn(symbol, mailroom)) {
        return detached(runOf(get(first)));
      }

      if (name && declarationIn(symbol, effectDeclaration)) {
        return engine.effectCall(name, symbol, node, get);
      }

      if (
        name === "match" &&
        declarationIn(symbol, /\/effect\/(?:dist|src)\/Option\./iu)
      ) {
        const branches = (input: Value, alternatives: Value) => {
          const yes = apply(alternatives.fields?.get("onSome") ?? empty, [
            input,
          ]);

          const no = apply(alternatives.fields?.get("onNone") ?? empty, []);

          return effect([...runOf(yes), ...runOf(no)], yes.result ?? no.result);
        };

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

      if (
        name === "use" &&
        first &&
        declarationIn(symbol, /\/effect\/(?:dist|src)\/Context\./iu)
      ) {
        return apply(get(first), [empty]);
      }

      return undefined;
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
      const name = leafName(callee);
      const caller = families.get(node.getSourceFile().fileName) ?? "external";
      const cap = operation(symbol, caller);

      if (cap) {
        const edge = { destination: cap.destination, operation: cap.name };

        if (cap.mode === "post") {
          return effect([{ ...edge, mode: "notify" }], {
            fields: new Map([["settled", effect([{ ...edge, mode: "wait" }])]]),
          });
        }

        return effect([
          {
            ...edge,
            mode: cap.mode === "door" ? "wait" : cap.mode,
            seal: cap.mode === "door" ? get(node.arguments[0]).key : undefined,
          },
        ]);
      }

      const port = name && rules.portOf(symbol, name);

      if (port) {
        const target = ports.get(port);

        return target ? apply(get(target), node.arguments.map(get)) : empty;
      }

      const adapted = engine.adapter(node, symbol, get);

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
            const id = symbolOf(parameter.name)?.id;

            if (id !== undefined) {
              const arg = args[i];
              scope.set(id, arg && arg !== empty ? arg : { key: String(id) });
            }
          }

          if (!isBlock(node.body)) {
            return engine.read(node.body, scope, stack);
          }

          stack.add(node);

          try {
            const run: Reach[] = [];
            let result: Value | undefined;

            for (const step of rules.functionSteps(node.body)) {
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

      if (name === "await" && first) {
        if (declarationIn(symbol, /\/effect\/(?:dist|src)\/Fiber\./iu)) {
          return effect(get(first).fiber ?? []);
        }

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
        const yes = get(node.whenTrue);
        const no = get(node.whenFalse);

        return effect([...runOf(yes), ...runOf(no)], yes.result ?? no.result);
      }

      if (isObjectLiteralExpression(node)) {
        return engine.object(node, scope, stack);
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

      for (const field of node.properties) {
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

          if (symbol) {
            fields.set(field.name.text, engine.resolve(symbol, scope, stack));
          }
        }
      }

      return { fields };
    },

    read(
      node: Expression,
      scope = new Map<number, Value>(),
      stack = new Set<Node>()
    ): Value {
      // shortcut: bounded local flow; replace with summary iteration if a registered route exceeds this depth.
      if (stack.has(node) || stack.size >= 45) {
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

      const value = symbol ? engine.resolve(symbol, scope, stack) : empty;

      if (value.invoke || value.run || value.fields) {
        return value;
      }

      // Only the completion member needs the receiver's abstract value. Other
      // members can use their resolved declaration or a symbolic seal key.
      if (isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
        const member = isPropertyAccessExpression(node)
          ? node.name
          : node.argumentExpression;

        if (isIdentifier(member) || isStringLiteral(member)) {
          if (member.text === "settled") {
            return (
              engine
                .read(node.expression, scope, stack)
                .fields?.get(member.text) ?? value
            );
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

      if (
        symbol.name === "recover" &&
        declarationIn(symbol, /\/workflow\/review\/(?:binding|tools)\.ts$/u)
      ) {
        return effect([
          { destination: "binding", mode: "wait", operation: "recover" },
        ]);
      }

      const node = declarationOf(symbol);

      if (!node) {
        return empty;
      }

      if (isVariableDeclaration(node) && node.initializer) {
        return engine.read(node.initializer, scope, stack);
      }

      if (isBindingElement(node)) {
        const { parent } = node.parent;
        const key = node.propertyName ?? node.name;

        if (
          key &&
          isIdentifier(key) &&
          isVariableDeclaration(parent) &&
          parent.initializer
        ) {
          return (
            engine
              .read(parent.initializer, scope, stack)
              .fields?.get(key.text) ?? empty
          );
        }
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

  return { ports, read: engine.read, symbolOf };
};

const portOf = (symbol: TsSymbol | undefined, name: string) => {
  if (
    declarationIn(symbol, /\/workflow\/review\/binding\.ts$/u) &&
    ["autoReport", "clearMarker", "sealed"].includes(name)
  ) {
    return `binding.${name}`;
  }

  if (
    declarationIn(symbol, /\/platform\/station\.ts$/u) &&
    ["apply", "hear"].includes(name)
  ) {
    return `station.${name}`;
  }

  if (name === "close" && declarationIn(symbol, /\/seal\/sessions\.ts$/u)) {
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

const combinator = (
  name: string,
  get: (node: Expression | undefined) => Value,
  callee: Expression,
  args: readonly Expression[]
): Value => {
  const [first, second] = args;

  if (name === "pipe" && isPropertyAccessExpression(callee)) {
    let value = get(callee.expression);

    for (const step of args) {
      value = apply(get(step), [value]);
    }

    return value;
  }

  if (name === "gen") {
    return apply(get(first), []);
  }

  if (name === "suspend") {
    return apply(get(first), []);
  }

  if (name === "fnUntraced") {
    return get(first);
  }

  if (name === "join") {
    return first
      ? effect(get(first).fiber ?? [])
      : { invoke: ([left = empty]) => effect(left.fiber ?? []) };
  }

  if (name === "asVoid") {
    return {
      invoke: ([left = empty]) => effect(runOf(left)),
      ...effect(runOf(get(first))),
    };
  }

  if (name === "flatMap" || name === "andThen") {
    const combine = (left: Value, next: Value) => {
      const right = next.invoke ? apply(next, [left.result ?? empty]) : next;

      return effect([...runOf(left), ...runOf(right)], right.result);
    };

    return second
      ? combine(get(first), get(second))
      : { invoke: ([left = empty]) => combine(left, get(first)) };
  }

  if (name === "all" && first && isArrayLiteralExpression(first)) {
    return effect(first.elements.flatMap((item) => runOf(get(item))));
  }

  if (name === "forEach" && second) {
    return effect(runOf(apply(get(second), [])));
  }

  if (forward.has(name)) {
    const value = get(first);

    return { ...value, invoke: ([left = empty]) => left };
  }

  return empty;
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
  files: readonly SemanticFile[]
) => evaluator(project, root, files, { combinator, functionSteps, portOf });
