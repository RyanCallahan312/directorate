import type { ESTree, Scope, SourceCode, Variable } from "@oxlint/plugins";
import { Schema, Predicate } from "effect";

const GLOBAL_OBJECTS = new Set(["globalThis", "window", "self", "global"]);

export const staticStringOf = (
  node: ESTree.Node | null | undefined
): string | undefined => {
  if (!node) {
    return undefined;
  }

  if (node.type === "Literal" && Predicate.isString(node.value)) {
    return node.value;
  }

  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? undefined;
  }

  return undefined;
};

export const nameOf = (node: ESTree.Node) => {
  if (node.type === "Identifier") {
    return node.name;
  }

  return staticStringOf(node);
};

export const memberName = (node: ESTree.Node) =>
  node.type === "MemberExpression" &&
  (!node.computed || staticStringOf(node.property) !== undefined)
    ? nameOf(node.property)
    : undefined;

export const enclosingFunction = (
  node: ESTree.Node
): ESTree.ArrowFunctionExpression | ESTree.Function | undefined => {
  for (let { parent } = node; parent; { parent } = parent) {
    if (
      parent.type === "ArrowFunctionExpression" ||
      parent.type === "FunctionExpression" ||
      parent.type === "FunctionDeclaration"
    ) {
      return parent;
    }
  }

  return undefined;
};

export const bindingOf = (
  source: SourceCode,
  node: ESTree.Node & { readonly name: string }
): Variable | undefined => {
  for (
    let scope: Scope | null = source.getScope(node);
    scope;
    scope = scope.upper
  ) {
    const binding = scope.set.get(node.name);

    if (binding) {
      return binding;
    }
  }

  return undefined;
};

export type NamedNode =
  | ESTree.BindingIdentifier
  | ESTree.IdentifierName
  | ESTree.IdentifierReference;

const isUnboundGlobal = (source: SourceCode, node: NamedNode) =>
  !(bindingOf(source, node)?.defs.length ?? 0);

const wrappedExpression = (node: ESTree.Node) =>
  node.type === "TSAsExpression" ||
  node.type === "TSSatisfiesExpression" ||
  node.type === "TSTypeAssertion" ||
  node.type === "TSNonNullExpression" ||
  node.type === "ParenthesizedExpression" ||
  node.type === "ChainExpression"
    ? node.expression
    : undefined;

export const carriesValue = (parent: ESTree.Node, node: ESTree.Node) => {
  if (parent.type === "ConditionalExpression") {
    return parent.consequent === node || parent.alternate === node;
  }

  if (parent.type === "LogicalExpression") {
    return parent.right === node || parent.operator !== "&&";
  }

  if (parent.type === "SequenceExpression") {
    return parent.expressions.at(-1) === node;
  }

  return wrappedExpression(parent) === node;
};

export const unwrap = (node: ESTree.Node): ESTree.Node => {
  const inner = wrappedExpression(node);

  return inner === undefined ? node : unwrap(inner);
};

export const destructuredPathOf = (
  declarator: ESTree.VariableDeclarator,
  target: ESTree.Node
): readonly string[] | undefined => {
  const path: string[] = [];
  let current: ESTree.Node = target;

  while (current !== declarator.id) {
    const { parent } = current;

    if (!parent) {
      return undefined;
    }

    if (parent.type === "AssignmentPattern" && parent.left === current) {
      current = parent;
      continue;
    }

    if (parent.type === "Property" && parent.value === current) {
      const key =
        !parent.computed || staticStringOf(parent.key) !== undefined
          ? nameOf(parent.key)
          : undefined;

      if (key === undefined) {
        return undefined;
      }

      path.push(key);
      current = parent.parent;

      if (current.type !== "ObjectPattern") {
        return undefined;
      }

      continue;
    }

    return undefined;
  }

  return path.toReversed();
};

export interface ImmutableVariableBinding {
  readonly init: ESTree.Expression;
  readonly path: readonly string[];
}

export const immutableVariableBinding = (
  source: SourceCode,
  node: NamedNode
): ImmutableVariableBinding | undefined => {
  const binding = bindingOf(source, node);

  if (!binding || binding.defs.length !== 1) {
    return undefined;
  }

  const [def] = binding.defs;

  if (!def || def.node.type !== "VariableDeclarator" || !def.node.init) {
    return undefined;
  }

  const isConst =
    def.node.parent.type === "VariableDeclaration" &&
    def.node.parent.kind === "const";

  const neverReassigned =
    isConst || binding.references.every((ref) => !ref.isWrite() || ref.init);

  if (!neverReassigned) {
    return undefined;
  }

  const path = destructuredPathOf(def.node, def.name);

  if (!path) {
    return undefined;
  }

  return { init: def.node.init, path };
};

interface ReferencePath {
  readonly root: ESTree.Node;
  readonly path: readonly string[];
}

export const referencePath = (
  source: SourceCode,
  expression: ESTree.Node,
  seen = new Set<ESTree.Node>()
): ReferencePath | undefined => {
  const node = unwrap(expression);

  if (seen.has(node)) {
    return undefined;
  }

  seen.add(node);

  if (node.type === "MemberExpression" || node.type === "TSQualifiedName") {
    const key =
      node.type === "MemberExpression" ? memberName(node) : node.right.name;

    const base = referencePath(
      source,
      node.type === "MemberExpression" ? node.object : node.left,
      seen
    );

    return base && key !== undefined
      ? { path: [...base.path, key], root: base.root }
      : undefined;
  }

  if (node.type === "Identifier") {
    const alias = immutableVariableBinding(source, node);

    if (alias) {
      const base = referencePath(source, alias.init, seen);

      return base && { path: [...base.path, ...alias.path], root: base.root };
    }
  }

  return { path: [], root: node };
};

export const importedReference = (
  source: SourceCode,
  expression: ESTree.Node,
  allowTypeOnly = false
): { module: string; path: readonly string[] } | undefined => {
  const ref = referencePath(source, expression);

  if (ref?.root.type !== "Identifier") {
    return undefined;
  }

  const [def] = bindingOf(source, ref.root)?.defs ?? [];
  const specifier = def?.node;

  if (
    !specifier ||
    (specifier.type !== "ImportSpecifier" &&
      specifier.type !== "ImportDefaultSpecifier" &&
      specifier.type !== "ImportNamespaceSpecifier")
  ) {
    return undefined;
  }

  const declaration = specifier.parent;

  if (declaration.type !== "ImportDeclaration") {
    return undefined;
  }

  if (
    !allowTypeOnly &&
    (declaration.importKind === "type" ||
      (specifier.type === "ImportSpecifier" && specifier.importKind === "type"))
  ) {
    return undefined;
  }

  const imported =
    specifier.type === "ImportSpecifier"
      ? nameOf(specifier.imported)
      : undefined;

  return {
    module: declaration.source.value,
    path:
      imported !== undefined && imported !== "" && imported !== "default"
        ? [imported, ...ref.path]
        : ref.path,
  };
};

// Normalize both `import { Effect } from "effect"` and fine-grained Effect imports.
export const effectMember = (
  source: SourceCode,
  expression: ESTree.Node,
  typeOnly = false
): string | undefined => {
  const ref = importedReference(source, expression, typeOnly);

  if (
    ref?.module === "effect" &&
    ref.path.length === 2 &&
    ref.path[0] === "Effect"
  ) {
    return ref.path[1];
  }

  if (ref?.module === "effect/Effect" && ref.path.length === 1) {
    return ref.path[0];
  }

  return undefined;
};

export const globalReference = (
  source: SourceCode,
  expression: ESTree.Node
): string[] | undefined => {
  const ref = referencePath(source, expression);

  if (ref?.root.type !== "Identifier" || !isUnboundGlobal(source, ref.root)) {
    return undefined;
  }

  const path = [ref.root.name, ...ref.path];
  const first = path.findIndex((name) => !GLOBAL_OBJECTS.has(name));

  return first === -1 ? [] : path.slice(first);
};

export const isCallback = (
  node: ESTree.Node | null | undefined
): node is
  | ESTree.ArrowFunctionExpression
  | (ESTree.Function & { type: "FunctionExpression" }) =>
  node?.type === "ArrowFunctionExpression" ||
  node?.type === "FunctionExpression";

export const resolvedValue = (source: SourceCode, expression: ESTree.Node) => {
  const ref = referencePath(source, expression);

  return ref?.path.length === 0 ? ref.root : undefined;
};

export const resolvedCallback = (
  source: SourceCode,
  expression: ESTree.Node
): ESTree.ArrowFunctionExpression | ESTree.Function | undefined => {
  const node = resolvedValue(source, expression);

  if (isCallback(node) || node?.type === "FunctionDeclaration") {
    return node;
  }

  if (node?.type === "Identifier") {
    const [def] = bindingOf(source, node)?.defs ?? [];

    if (def?.node.type === "FunctionDeclaration" && def.node.body) {
      return def.node;
    }
  }

  return undefined;
};

const isSyntaxNode = Schema.is(
  Schema.declare(
    (value): value is ESTree.Node =>
      Predicate.isObject(value) && Predicate.isString(value["type"])
  )
);

export const syntaxChildren = function* syntaxChildren(
  source: SourceCode,
  node: ESTree.Node
) {
  const keys = source.visitorKeys[node.type] ?? [];

  for (const [key, value] of Object.entries(node)) {
    if (!keys.includes(key)) {
      continue;
    }

    const candidates: readonly unknown[] = Array.isArray(value)
      ? value
      : [value];

    for (const candidate of candidates) {
      if (isSyntaxNode(candidate)) {
        yield candidate;
      }
    }
  }
};

export const returnedExpressions = function* returnedExpressions(
  source: SourceCode,
  body: ESTree.Node
): Generator<ESTree.Node> {
  const returnsIn = function* returnsIn(
    node: ESTree.Node
  ): Generator<ESTree.Node> {
    if (node.type === "ReturnStatement" && node.argument) {
      yield node.argument;
    } else if (!isCallback(node) && node.type !== "FunctionDeclaration") {
      for (const child of syntaxChildren(source, node)) {
        yield* returnsIn(child);
      }
    }
  };

  if (body.type === "BlockStatement") {
    yield* returnsIn(body);
  } else {
    yield body;
  }
};

export interface ModuleReference {
  readonly isTypeOnly: boolean;
  readonly node: ESTree.Node;
  readonly specifier: string;
}

export const moduleReferenceVisitors = (
  visit: (reference: ModuleReference) => void
) => {
  const visitSource = (node: ESTree.Node | null, isTypeOnly: boolean) => {
    const specifier = staticStringOf(node);

    if (node && specifier !== undefined) {
      visit({ isTypeOnly, node, specifier });
    }
  };

  return {
    ExportAllDeclaration(node: ESTree.ExportAllDeclaration) {
      visitSource(node.source, node.exportKind === "type");
    },
    ExportNamedDeclaration(node: ESTree.ExportNamedDeclaration) {
      const isTypeOnly =
        node.exportKind === "type" ||
        (node.specifiers.length > 0 &&
          node.specifiers.every(
            (specifier) => specifier.exportKind === "type"
          ));

      visitSource(node.source, isTypeOnly);
    },
    ImportDeclaration(node: ESTree.ImportDeclaration) {
      const isTypeOnly =
        node.importKind === "type" ||
        (node.specifiers.length > 0 &&
          node.specifiers.every(
            (specifier) =>
              specifier.type === "ImportSpecifier" &&
              specifier.importKind === "type"
          ));

      visitSource(node.source, isTypeOnly);
    },
    ImportExpression(node: ESTree.ImportExpression) {
      visitSource(node.source, false);
    },
    TSExternalModuleReference(node: ESTree.TSExternalModuleReference) {
      const isTypeOnly =
        node.parent.type === "TSImportEqualsDeclaration" &&
        node.parent.importKind === "type";

      visitSource(node.expression, isTypeOnly);
    },
    TSImportType(node: ESTree.TSImportType) {
      visitSource(node.source, true);
    },
  };
};
