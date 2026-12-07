import type { ESTree, SourceCode, Variable } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";
import { Predicate } from "effect";

import {
  bindingOf,
  immutableVariableBinding,
  isGlobalObject,
  isUnboundGlobal,
  memberName,
  moduleReferenceVisitors,
  staticStringOf,
  unwrap,
} from "./syntax.ts";
import type { NamedNode } from "./syntax.ts";

const BANNED_TIMER_MODULES = new Set([
  "node:timers",
  "node:timers/promises",
  "timers",
  "timers/promises",
]);

const GLOBAL_OBJECTS = new Set(["globalThis", "window", "self", "global"]);
const CALL_HELPERS = new Set(["apply", "bind", "call"]);
const TIMER_WAITS = new Set(["setInterval", "setTimeout"]);

type WaitName =
  | "Bun.sleep"
  | "Bun.sleepSync"
  | "Promise.withResolvers"
  | "setInterval"
  | "setTimeout";

type ResolvedTarget =
  | { readonly kind: "constructor"; readonly name: "Bun" | "Promise" }
  | { readonly kind: "globalObject" }
  | { readonly kind: "wait"; readonly name: WaitName };

const stepTarget = (
  target: ResolvedTarget,
  property: string
): ResolvedTarget | undefined => {
  if (target.kind === "globalObject") {
    if (GLOBAL_OBJECTS.has(property)) {
      return { kind: "globalObject" };
    }

    if (property === "Promise" || property === "Bun") {
      return { kind: "constructor", name: property };
    }

    if (property === "setTimeout" || property === "setInterval") {
      return { kind: "wait", name: property };
    }

    return;
  }

  if (target.kind === "constructor") {
    if (target.name === "Promise" && property === "withResolvers") {
      return { kind: "wait", name: "Promise.withResolvers" };
    }

    if (
      target.name === "Bun" &&
      (property === "sleep" || property === "sleepSync")
    ) {
      return { kind: "wait", name: `Bun.${property}` };
    }

    return;
  }

  if (CALL_HELPERS.has(property)) {
    return target;
  }
};

const resolveIdentifierTarget = (
  source: SourceCode,
  node: NamedNode,
  seen: Set<ESTree.Node>
): ResolvedTarget | undefined => {
  if (isUnboundGlobal(source, node)) {
    const { name } = node;

    if (GLOBAL_OBJECTS.has(name)) {
      return { kind: "globalObject" };
    }

    if (name === "Promise" || name === "Bun") {
      return { kind: "constructor", name };
    }

    if (name === "setTimeout" || name === "setInterval") {
      return { kind: "wait", name };
    }

    return;
  }

  const bound = immutableVariableBinding(source, node);

  if (!bound) {
    return;
  }

  let current = resolveTarget(source, bound.init, seen);

  for (const segment of bound.path) {
    if (!current) {
      return;
    }

    current = stepTarget(current, segment);
  }

  return current;
};

const resolveTarget = (
  source: SourceCode,
  expression: ESTree.Node,
  seen = new Set<ESTree.Node>()
): ResolvedTarget | undefined => {
  const node = unwrap(expression);

  if (seen.has(node)) {
    return;
  }

  seen.add(node);

  if (node.type === "Identifier") {
    return resolveIdentifierTarget(source, node, seen);
  }

  if (node.type === "MemberExpression") {
    const prop = memberName(node);

    if (prop === undefined) {
      return;
    }

    const base = resolveTarget(source, node.object, seen);

    return base ? stepTarget(base, prop) : undefined;
  }

  if (
    node.type === "CallExpression" &&
    node.callee.type === "MemberExpression" &&
    memberName(node.callee) === "bind"
  ) {
    const bound = resolveTarget(source, node.callee.object, seen);

    return bound?.kind === "wait" ? bound : undefined;
  }
};

const collectAliasVariables = (
  source: SourceCode,
  expression: ESTree.Node,
  out: Set<Variable>,
  seen = new Set<ESTree.Node>()
) => {
  const node = unwrap(expression);

  if (seen.has(node)) {
    return;
  }

  seen.add(node);

  if (node.type === "Identifier") {
    const binding = bindingOf(source, node);

    if (binding) {
      out.add(binding);
    }

    const bound = immutableVariableBinding(source, node);

    if (bound) {
      collectAliasVariables(source, bound.init, out, seen);
    }

    return;
  }

  if (node.type === "MemberExpression") {
    collectAliasVariables(source, node.object, out, seen);

    return;
  }

  if (
    node.type === "CallExpression" &&
    node.callee.type === "MemberExpression" &&
    memberName(node.callee) === "bind"
  ) {
    collectAliasVariables(source, node.callee.object, out, seen);
  }
};

const isBindCall = (node: ESTree.CallExpression) =>
  node.callee.type === "MemberExpression" && memberName(node.callee) === "bind";

const resolveExecutorFunction = (
  source: SourceCode,
  argument: ESTree.Node | undefined
): ESTree.ArrowFunctionExpression | ESTree.Function | undefined => {
  if (!argument || argument.type === "SpreadElement") {
    return;
  }

  const node = unwrap(argument);

  if (
    node.type === "ArrowFunctionExpression" ||
    node.type === "FunctionExpression"
  ) {
    return node;
  }

  if (node.type === "Identifier") {
    const bound = immutableVariableBinding(source, node);

    if (bound && bound.path.length === 0) {
      return resolveExecutorFunction(source, bound.init);
    }
  }
};

const isAstNode = (value: unknown): value is ESTree.Node =>
  Predicate.isObject(value) &&
  "type" in value &&
  Predicate.isString(value["type"]);

const findTimerCallsInBody = (
  source: SourceCode,
  root: ESTree.Node
): ESTree.CallExpression[] => {
  const found: ESTree.CallExpression[] = [];

  const visit = (node: ESTree.Node) => {
    if (
      node !== root &&
      (node.type === "ArrowFunctionExpression" ||
        node.type === "FunctionExpression" ||
        node.type === "FunctionDeclaration")
    ) {
      return;
    }

    if (node.type === "CallExpression" && !isBindCall(node)) {
      const target = resolveTarget(source, node.callee);

      if (target?.kind === "wait" && TIMER_WAITS.has(target.name)) {
        found.push(node);
      }
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === "parent") {
        continue;
      }

      if (Array.isArray(value)) {
        for (const item of value) {
          if (isAstNode(item)) {
            visit(item);
          }
        }
      } else if (isAstNode(value)) {
        visit(value);
      }
    }
  };

  visit(root);

  return found;
};

const NON_VALUE_PARENT_TYPES = new Set([
  "BreakStatement",
  "ClassDeclaration",
  "ClassExpression",
  "ContinueStatement",
  "ExportSpecifier",
  "FunctionDeclaration",
  "FunctionExpression",
  "ImportDefaultSpecifier",
  "ImportNamespaceSpecifier",
  "ImportSpecifier",
  "LabeledStatement",
  "TSQualifiedName",
  "TSTypeQuery",
  "TSTypeReference",
]);

const isValueExpressionPosition = (node: ESTree.Node): boolean => {
  const { parent } = node;

  if (!parent || NON_VALUE_PARENT_TYPES.has(parent.type)) {
    return false;
  }

  if (parent.type === "VariableDeclarator") {
    return parent.init === node;
  }

  if (parent.type === "MemberExpression") {
    return (
      parent.object === node || (parent.computed && parent.property === node)
    );
  }

  if (parent.type === "Property") {
    return (
      parent.parent.type === "ObjectExpression" &&
      (parent.value === node || (parent.computed && parent.key === node))
    );
  }

  if (parent.type === "CallExpression") {
    return parent.callee !== node;
  }

  return !parent.type.startsWith("TS");
};

const isInsideTypeNode = (node: ESTree.Node): boolean => {
  for (let current = node.parent; current; current = current.parent) {
    if (
      current.type.startsWith("TS") &&
      current.type !== "TSAsExpression" &&
      current.type !== "TSSatisfiesExpression" &&
      current.type !== "TSTypeAssertion" &&
      current.type !== "TSNonNullExpression"
    ) {
      return true;
    }
  }

  return false;
};

const isParentBindOrCallHelper = (node: ESTree.Node) =>
  node.parent?.type === "MemberExpression" &&
  node.parent.object === node &&
  CALL_HELPERS.has(memberName(node.parent) ?? "");

const isDeclaratorInit = (node: ESTree.Node) => {
  let current = node;

  while (
    current.parent &&
    (current.parent.type === "TSAsExpression" ||
      current.parent.type === "TSSatisfiesExpression" ||
      current.parent.type === "TSTypeAssertion" ||
      current.parent.type === "TSNonNullExpression" ||
      current.parent.type === "ParenthesizedExpression")
  ) {
    current = current.parent;
  }

  return (
    current.parent?.type === "VariableDeclarator" &&
    current.parent.init === current
  );
};

interface PendingCall {
  readonly call: ESTree.CallExpression;
  readonly name: WaitName;
}

interface PendingReference {
  readonly name: WaitName;
  readonly node: ESTree.Node;
  readonly variable?: Variable | undefined;
}

const isRequireTimerCall = (
  source: SourceCode,
  node: ESTree.CallExpression
) => {
  const callee = unwrap(node.callee);

  if (
    callee.type !== "Identifier" ||
    !isUnboundGlobal(source, callee, "require")
  ) {
    return false;
  }

  const [first] = node.arguments;
  const specifier = first ? staticStringOf(first) : undefined;

  return specifier !== undefined && BANNED_TIMER_MODULES.has(specifier);
};

export const noNativeWaitRule = defineRule({
  create(context) {
    const source = context.sourceCode;
    const coveredTimerCalls = new Set<ESTree.CallExpression>();
    const calledVariables = new Set<Variable>();
    const pendingCalls: PendingCall[] = [];
    const pendingReferences: PendingReference[] = [];

    const checkBindingPattern = (
      declarator: ESTree.VariableDeclarator,
      pattern: ESTree.Node
    ) => {
      if (pattern.type === "Identifier") {
        const resolved = resolveIdentifierTarget(source, pattern, new Set());

        if (resolved?.kind === "wait") {
          pendingReferences.push({
            name: resolved.name,
            node:
              declarator.id === pattern && declarator.init
                ? declarator.init
                : pattern,
            variable: bindingOf(source, pattern),
          });
        }

        return;
      }

      if (pattern.type === "AssignmentPattern") {
        checkBindingPattern(declarator, pattern.left);

        return;
      }

      if (pattern.type === "ObjectPattern") {
        for (const prop of pattern.properties) {
          if (prop.type === "Property") {
            checkBindingPattern(declarator, prop.value);
          }
        }
      }
    };

    const recordDirectValueReference = (
      node: ESTree.MemberExpression | NamedNode
    ) => {
      if (
        !isValueExpressionPosition(node) ||
        isInsideTypeNode(node) ||
        isParentBindOrCallHelper(node) ||
        isDeclaratorInit(node)
      ) {
        return;
      }

      if (node.type === "Identifier" && !isUnboundGlobal(source, node)) {
        return;
      }

      const resolved = resolveTarget(source, node);

      if (resolved?.kind !== "wait") {
        return;
      }

      if (
        node.type === "MemberExpression" &&
        CALL_HELPERS.has(memberName(node) ?? "") &&
        node.parent.type === "CallExpression" &&
        node.parent.callee === node
      ) {
        return;
      }

      if (
        node.type === "MemberExpression" &&
        isGlobalObject(source, node.object) &&
        GLOBAL_OBJECTS.has(memberName(node) ?? "")
      ) {
        return;
      }

      pendingReferences.push({ name: resolved.name, node });
    };

    return {
      ...moduleReferenceVisitors(({ isTypeOnly, node, specifier }) => {
        if (!isTypeOnly && BANNED_TIMER_MODULES.has(specifier)) {
          context.report({
            data: { specifier },
            messageId: "timerImport",
            node,
          });
        }
      }),
      CallExpression(node) {
        if (isRequireTimerCall(source, node)) {
          const [first] = node.arguments;
          const specifier = first ? (staticStringOf(first) ?? "") : "";
          context.report({
            data: { specifier },
            messageId: "timerImport",
            node: first ?? node,
          });

          return;
        }

        if (coveredTimerCalls.has(node)) {
          collectAliasVariables(source, node.callee, calledVariables);

          return;
        }

        if (isBindCall(node)) {
          if (!isDeclaratorInit(node)) {
            const bound = resolveTarget(source, node);

            if (bound?.kind === "wait") {
              pendingReferences.push({ name: bound.name, node });
            }
          }

          return;
        }

        const target = resolveTarget(source, node.callee);

        if (target?.kind === "wait") {
          collectAliasVariables(source, node.callee, calledVariables);
          pendingCalls.push({ call: node, name: target.name });
        }
      },
      Identifier: recordDirectValueReference,
      MemberExpression: recordDirectValueReference,
      NewExpression(node) {
        const target = resolveTarget(source, node.callee);

        if (target?.kind !== "constructor" || target.name !== "Promise") {
          return;
        }

        const executor = resolveExecutorFunction(source, node.arguments[0]);

        if (!executor?.body) {
          return;
        }

        const timerCalls = findTimerCallsInBody(source, executor.body);

        if (timerCalls.length === 0) {
          return;
        }

        for (const call of timerCalls) {
          coveredTimerCalls.add(call);
          collectAliasVariables(source, call.callee, calledVariables);
        }

        context.report({ messageId: "promiseTimer", node });
      },
      "Program:exit"() {
        for (const { call, name } of pendingCalls) {
          if (coveredTimerCalls.has(call)) {
            continue;
          }

          context.report({
            data: { name },
            messageId: "nativeWait",
            node: call,
          });
        }

        for (const reference of pendingReferences) {
          if (reference.variable && calledVariables.has(reference.variable)) {
            continue;
          }

          context.report({
            data: { name: reference.name },
            messageId: "nativeWait",
            node: reference.node,
          });
        }
      },
      VariableDeclarator(node) {
        if (!node.init) {
          return;
        }

        checkBindingPattern(node, node.id);
      },
    };
  },
  meta: {
    docs: {
      description:
        "Disallow native waits (setTimeout, setInterval, timers/promises, Promise.withResolvers, Bun.sleep/sleepSync, and timer-wrapped Promises) through direct calls or resolved aliases.",
    },
    messages: {
      nativeWait:
        "Do not use native wait `{{name}}`. Use Effect Clock/TestClock, machine delays, Deferred, or Latch instead.",
      promiseTimer:
        "Do not wrap native timers in `new Promise(...)`. Use Effect Clock/TestClock, Deferred, or Latch instead.",
      timerImport:
        "Do not import native timer module `{{specifier}}`. Use Effect Clock/TestClock or machine delays instead.",
    },
    type: "problem",
  },
});
