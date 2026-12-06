import type { ESTree, SourceCode } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";

import {
  bindingOf,
  immutableVariableBinding,
  isGlobalObject,
  isUnboundGlobal,
  memberName,
  nameOf,
  staticStringOf,
  unwrap,
} from "./syntax.ts";
import type { NamedNode } from "./syntax.ts";

const PROCESS_MODULES = new Set(["node:process", "process"]);
const GLOBAL_OBJECTS = new Set(["globalThis", "window", "self", "global"]);

const PROCESS_MUTATION_METHODS = new Map<string, ReadonlySet<string>>([
  ["Object", new Set(["defineProperties", "defineProperty"])],
  ["Reflect", new Set(["defineProperty", "deleteProperty", "set"])],
]);

const isRequireOf = (
  source: SourceCode,
  node: ESTree.Node,
  modules: ReadonlySet<string>
) => {
  if (node.type !== "CallExpression") {
    return false;
  }

  const callee = unwrap(node.callee);

  if (
    callee.type !== "Identifier" ||
    !isUnboundGlobal(source, callee, "require")
  ) {
    return false;
  }

  const [first] = node.arguments;
  const specifier = first ? staticStringOf(first) : undefined;

  return specifier !== undefined && modules.has(specifier);
};

const isProcessImport = (source: SourceCode, node: NamedNode) => {
  for (const { node: def } of bindingOf(source, node)?.defs ?? []) {
    if (
      def.type !== "ImportDefaultSpecifier" &&
      def.type !== "ImportNamespaceSpecifier" &&
      def.type !== "ImportSpecifier"
    ) {
      continue;
    }

    if (
      def.parent.type !== "ImportDeclaration" ||
      def.parent.importKind === "type" ||
      !PROCESS_MODULES.has(def.parent.source.value)
    ) {
      continue;
    }

    if (def.type !== "ImportSpecifier") {
      return true;
    }

    if (def.importKind !== "type" && nameOf(def.imported) === "default") {
      return true;
    }
  }

  return false;
};

const isProcessObject = (
  source: SourceCode,
  expression: ESTree.Node,
  seen = new Set<ESTree.Node>()
): boolean => {
  const node = unwrap(expression);

  if (seen.has(node)) {
    return false;
  }

  seen.add(node);

  if (node.type === "Identifier") {
    if (isUnboundGlobal(source, node, "process")) {
      return true;
    }

    if (isProcessImport(source, node)) {
      return true;
    }

    const bound = immutableVariableBinding(source, node);

    if (!bound) {
      return false;
    }

    if (bound.path.length === 0) {
      return isProcessObject(source, bound.init, seen);
    }

    return (
      bound.path.at(-1) === "process" &&
      bound.path.slice(0, -1).every((segment) => GLOBAL_OBJECTS.has(segment)) &&
      isGlobalObject(source, bound.init, seen)
    );
  }

  if (node.type === "MemberExpression") {
    return (
      memberName(node) === "process" &&
      isGlobalObject(source, node.object, seen)
    );
  }

  if (node.type === "AwaitExpression") {
    const inner = unwrap(node.argument);

    if (inner.type === "ImportExpression") {
      const specifier = staticStringOf(inner.source);

      return specifier !== undefined && PROCESS_MODULES.has(specifier);
    }
  }

  return isRequireOf(source, node, PROCESS_MODULES);
};

type SymbolFactory = "Symbol" | "Symbol.for";

const resolveSymbolFromPath = (
  source: SourceCode,
  init: ESTree.Expression,
  path: readonly string[],
  seen: Set<ESTree.Node>
): SymbolFactory | undefined => {
  if (path.length === 0) {
    return resolveSymbolFactory(source, init, seen);
  }

  const last = path.at(-1);
  const prefix = path.slice(0, -1);

  if (
    last === "Symbol" &&
    prefix.every((segment) => GLOBAL_OBJECTS.has(segment)) &&
    isGlobalObject(source, init, seen)
  ) {
    return "Symbol";
  }

  if (last !== "for") {
    return;
  }

  if (prefix.length === 0) {
    return resolveSymbolFactory(source, init, seen) === "Symbol"
      ? "Symbol.for"
      : undefined;
  }

  if (
    prefix.at(-1) === "Symbol" &&
    prefix.slice(0, -1).every((segment) => GLOBAL_OBJECTS.has(segment)) &&
    isGlobalObject(source, init, seen)
  ) {
    return "Symbol.for";
  }
};

const resolveSymbolFactory = (
  source: SourceCode,
  expression: ESTree.Node,
  seen = new Set<ESTree.Node>()
): SymbolFactory | undefined => {
  const node = unwrap(expression);

  if (seen.has(node)) {
    return;
  }

  seen.add(node);

  if (node.type === "Identifier") {
    if (isUnboundGlobal(source, node, "Symbol")) {
      return "Symbol";
    }

    const bound = immutableVariableBinding(source, node);

    return bound
      ? resolveSymbolFromPath(source, bound.init, bound.path, seen)
      : undefined;
  }

  if (node.type === "MemberExpression") {
    const prop = memberName(node);

    if (prop === "Symbol" && isGlobalObject(source, node.object, seen)) {
      return "Symbol";
    }

    if (
      prop === "for" &&
      resolveSymbolFactory(source, node.object, seen) === "Symbol"
    ) {
      return "Symbol.for";
    }
  }
};

const isSymbolType = (type: ESTree.TSType | undefined): boolean => {
  if (!type) {
    return false;
  }

  if (type.type === "TSSymbolKeyword") {
    return true;
  }

  if (type.type === "TSParenthesizedType") {
    return isSymbolType(type.typeAnnotation);
  }

  if (type.type === "TSTypeOperator" && type.operator === "unique") {
    return isSymbolType(type.typeAnnotation);
  }

  return false;
};

const hasSymbolAnnotation = (source: SourceCode, node: NamedNode) => {
  const binding = bindingOf(source, node);

  if (!binding) {
    return false;
  }

  return binding.defs.some(
    ({ name }) =>
      name.type === "Identifier" &&
      isSymbolType(name.typeAnnotation?.typeAnnotation)
  );
};

const objectPropertyValue = (
  object: ESTree.ObjectExpression,
  property: string
): ESTree.Node | undefined => {
  for (const entry of object.properties) {
    if (
      entry.type === "Property" &&
      (!entry.computed || staticStringOf(entry.key) !== undefined) &&
      nameOf(entry.key) === property
    ) {
      return entry.value;
    }
  }
};

const resolvePathInExpression = (
  source: SourceCode,
  expression: ESTree.Node,
  path: readonly string[],
  seen: Set<ESTree.Node>
): ESTree.Node | undefined => {
  let current: ESTree.Node | undefined = unwrap(expression);

  for (const segment of path) {
    if (!current || seen.has(current)) {
      return;
    }

    if (current.type === "Identifier") {
      seen.add(current);
      const bound = immutableVariableBinding(source, current);

      if (!bound) {
        return;
      }

      current = resolvePathInExpression(source, bound.init, bound.path, seen);
    }

    if (current?.type !== "ObjectExpression") {
      return;
    }

    current = objectPropertyValue(current, segment);

    if (current) {
      current = unwrap(current);
    }
  }

  return current;
};

const isSymbolKey = (
  source: SourceCode,
  expression: ESTree.Node,
  seen = new Set<ESTree.Node>()
): boolean => {
  const node = unwrap(expression);

  if (seen.has(node)) {
    return false;
  }

  seen.add(node);

  if (node.type === "CallExpression") {
    return resolveSymbolFactory(source, node.callee, seen) !== undefined;
  }

  if (node.type === "Identifier") {
    if (hasSymbolAnnotation(source, node)) {
      return true;
    }

    const bound = immutableVariableBinding(source, node);

    if (!bound) {
      return false;
    }

    const resolved = resolvePathInExpression(
      source,
      bound.init,
      bound.path,
      new Set(seen)
    );

    return resolved !== undefined && isSymbolKey(source, resolved, seen);
  }

  if (node.type === "MemberExpression") {
    const prop = memberName(node);

    if (prop === undefined) {
      return false;
    }

    const resolved = resolvePathInExpression(
      source,
      node.object,
      [prop],
      new Set(seen)
    );

    return resolved !== undefined && isSymbolKey(source, resolved, seen);
  }

  return false;
};

const typeMentionsSymbolKey = (type: ESTree.TSType): boolean => {
  if (isSymbolType(type)) {
    return true;
  }

  switch (type.type) {
    case "TSParenthesizedType": {
      return typeMentionsSymbolKey(type.typeAnnotation);
    }

    case "TSUnionType":
    case "TSIntersectionType": {
      return type.types.some((member) => typeMentionsSymbolKey(member));
    }

    case "TSTypeReference": {
      if (
        type.typeName.type === "Identifier" &&
        type.typeName.name === "Record"
      ) {
        const keyType = type.typeArguments?.params[0];

        return keyType !== undefined && typeMentionsSymbolKey(keyType);
      }

      return false;
    }

    case "TSTypeLiteral": {
      return type.members.some(
        (member) =>
          (member.type === "TSIndexSignature" &&
            member.parameters.some((param) =>
              isSymbolType(param.typeAnnotation?.typeAnnotation)
            )) ||
          (member.type === "TSPropertySignature" && member.computed)
      );
    }

    default: {
      return false;
    }
  }
};

const hasSymbolIndexedAssertion = (expression: ESTree.Node): boolean => {
  let current = expression;

  while (true) {
    if (
      current.type === "TSAsExpression" ||
      current.type === "TSTypeAssertion"
    ) {
      if (typeMentionsSymbolKey(current.typeAnnotation)) {
        return true;
      }

      current = current.expression;
      continue;
    }

    if (
      current.type === "ParenthesizedExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "ChainExpression"
    ) {
      current = current.expression;
      continue;
    }

    return false;
  }
};

interface ResolvedMutationCallee {
  readonly invokeKind: "apply" | "call" | "direct";
  readonly method: string;
}

const resolveGlobalNamespace = (
  source: SourceCode,
  expression: ESTree.Node,
  seen: Set<ESTree.Node>
): "Object" | "Reflect" | undefined => {
  const node = unwrap(expression);

  if (seen.has(node)) {
    return;
  }

  seen.add(node);

  if (node.type === "Identifier") {
    if (isUnboundGlobal(source, node, "Object")) {
      return "Object";
    }

    if (isUnboundGlobal(source, node, "Reflect")) {
      return "Reflect";
    }

    const bound = immutableVariableBinding(source, node);

    if (!bound) {
      return;
    }

    if (bound.path.length === 0) {
      return resolveGlobalNamespace(source, bound.init, seen);
    }

    const last = bound.path.at(-1);

    if (
      (last === "Object" || last === "Reflect") &&
      bound.path.slice(0, -1).every((segment) => GLOBAL_OBJECTS.has(segment)) &&
      isGlobalObject(source, bound.init, seen)
    ) {
      return last;
    }

    return;
  }

  if (node.type === "MemberExpression") {
    const prop = memberName(node);

    if (
      (prop === "Object" || prop === "Reflect") &&
      isGlobalObject(source, node.object, seen)
    ) {
      return prop;
    }
  }
};

const resolveMutationFromPath = (
  source: SourceCode,
  init: ESTree.Expression,
  path: readonly string[],
  seen: Set<ESTree.Node>
): ResolvedMutationCallee | undefined => {
  if (path.length === 0) {
    return resolveMutationMethod(source, init, seen);
  }

  const last = path.at(-1);
  const prefix = path.slice(0, -1);

  if (!last) {
    return;
  }

  if (prefix.length === 0) {
    const namespace = resolveGlobalNamespace(source, init, seen);

    return namespace && PROCESS_MUTATION_METHODS.get(namespace)?.has(last)
      ? { invokeKind: "direct", method: `${namespace}.${last}` }
      : undefined;
  }

  const namespace = prefix.at(-1);

  if (
    (namespace === "Object" || namespace === "Reflect") &&
    PROCESS_MUTATION_METHODS.get(namespace)?.has(last) &&
    prefix.slice(0, -1).every((segment) => GLOBAL_OBJECTS.has(segment)) &&
    isGlobalObject(source, init, seen)
  ) {
    return { invokeKind: "direct", method: `${namespace}.${last}` };
  }
};

const resolveMutationMethod = (
  source: SourceCode,
  expression: ESTree.Node,
  seen = new Set<ESTree.Node>()
): ResolvedMutationCallee | undefined => {
  const node = unwrap(expression);

  if (seen.has(node)) {
    return;
  }

  seen.add(node);

  if (node.type === "MemberExpression") {
    const prop = memberName(node);

    if (prop === undefined) {
      return;
    }

    if (prop === "call" || prop === "apply") {
      const inner = resolveMutationMethod(source, node.object, seen);

      return inner ? { invokeKind: prop, method: inner.method } : undefined;
    }

    const namespace = resolveGlobalNamespace(source, node.object, seen);

    return namespace && PROCESS_MUTATION_METHODS.get(namespace)?.has(prop)
      ? { invokeKind: "direct", method: `${namespace}.${prop}` }
      : undefined;
  }

  if (node.type === "Identifier") {
    const bound = immutableVariableBinding(source, node);

    return bound
      ? resolveMutationFromPath(source, bound.init, bound.path, seen)
      : undefined;
  }

  if (
    node.type === "CallExpression" &&
    node.callee.type === "MemberExpression" &&
    memberName(node.callee) === "bind"
  ) {
    const inner = resolveMutationMethod(source, node.callee.object, seen);

    return inner ? { invokeKind: "direct", method: inner.method } : undefined;
  }
};

const callArgumentsFor = (
  call: ESTree.CallExpression,
  invokeKind: ResolvedMutationCallee["invokeKind"]
): readonly (ESTree.Node | null | undefined)[] => {
  if (invokeKind === "direct") {
    return call.arguments;
  }

  if (invokeKind === "call") {
    return call.arguments.slice(1);
  }

  const [, argsArray] = call.arguments;

  return argsArray?.type === "ArrayExpression" ? argsArray.elements : [];
};

const checkDestructuredProcess = (
  source: SourceCode,
  pattern: ESTree.ObjectAssignmentTarget | ESTree.ObjectPattern,
  initializer: ESTree.Node,
  report: (node: ESTree.Node) => void
) => {
  if (!isProcessObject(source, initializer)) {
    return;
  }

  for (const prop of pattern.properties) {
    if (
      prop.type === "Property" &&
      prop.computed &&
      isSymbolKey(source, prop.key)
    ) {
      report(prop);
    }
  }
};

export const noProcessStorageSlotRule = defineRule({
  createOnce(context) {
    const reportSlot = (node: ESTree.Node) => {
      context.report({ messageId: "symbolSlot", node });
    };

    return {
      AssignmentExpression(node) {
        if (node.left.type === "ObjectPattern") {
          checkDestructuredProcess(
            context.sourceCode,
            node.left,
            node.right,
            reportSlot
          );
        }
      },
      BinaryExpression(node) {
        if (
          node.operator === "in" &&
          isProcessObject(context.sourceCode, node.right) &&
          isSymbolKey(context.sourceCode, node.left)
        ) {
          reportSlot(node);
        }
      },
      CallExpression(node) {
        const source = context.sourceCode;
        const resolved = resolveMutationMethod(source, node.callee);

        if (!resolved) {
          return;
        }

        const [target, key] = callArgumentsFor(node, resolved.invokeKind);

        if (!target || target.type === "SpreadElement") {
          return;
        }

        if (!isProcessObject(source, target)) {
          return;
        }

        if (resolved.method === "Reflect.deleteProperty") {
          if (key && key.type !== "SpreadElement" && isSymbolKey(source, key)) {
            reportSlot(node);
          }

          return;
        }

        context.report({
          data: { method: resolved.method },
          messageId: "processMutation",
          node,
        });
      },
      MemberExpression(node) {
        const source = context.sourceCode;

        if (!node.computed || !isProcessObject(source, node.object)) {
          return;
        }

        if (
          isSymbolKey(source, node.property) ||
          hasSymbolIndexedAssertion(node.object)
        ) {
          reportSlot(node);
        }
      },
      VariableDeclarator(node) {
        if (node.id.type === "ObjectPattern" && node.init) {
          checkDestructuredProcess(
            context.sourceCode,
            node.id,
            node.init,
            reportSlot
          );
        }
      },
    };
  },
  meta: {
    docs: {
      description:
        "Disallow storing hidden state on ambient or imported process via Symbol slots or Object.defineProperty / Reflect.set.",
    },
    messages: {
      processMutation:
        "Do not install or mutate properties on `process` via `{{method}}`. Model shared state as an explicit Effect service or Layer.",
      symbolSlot:
        "Do not read, write, or probe Symbol storage slots on `process`. Model shared state as an explicit Effect service or Layer.",
    },
    type: "problem",
  },
});
