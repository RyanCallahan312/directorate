import type { ESTree, Scope, SourceCode, Variable } from "@oxlint/plugins";
import { Predicate } from "effect";

const GLOBAL_OBJECTS = new Set(["globalThis", "window", "self", "global"]);

export const staticStringOf = (node: ESTree.Node | null | undefined) => {
  if (!node) {
    return;
  }

  if (node.type === "Literal" && Predicate.isString(node.value)) {
    return node.value;
  }

  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? undefined;
  }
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

export const calleeName = (node: ESTree.Node) =>
  node.type === "Identifier" ? node.name : memberName(node);

export const propertyName = (
  node: ESTree.ObjectProperty | ESTree.ObjectMethodProperty
) => (node.computed ? staticStringOf(node.key) : nameOf(node.key));

export const enclosingFunction = (node: ESTree.Node) => {
  for (let { parent } = node; parent; { parent } = parent) {
    if (
      parent.type === "ArrowFunctionExpression" ||
      parent.type === "FunctionExpression" ||
      parent.type === "FunctionDeclaration"
    ) {
      return parent;
    }
  }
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
};

export type NamedNode =
  | ESTree.BindingIdentifier
  | ESTree.IdentifierName
  | ESTree.IdentifierReference;

export const isUnboundGlobal = (
  source: SourceCode,
  node: NamedNode,
  expected?: string | ReadonlySet<string>
) => {
  if (expected !== undefined) {
    const matches = Predicate.isString(expected)
      ? node.name === expected
      : expected.has(node.name);

    if (!matches) {
      return false;
    }
  }

  return !(bindingOf(source, node)?.defs.length ?? 0);
};

export const carriesValue = (parent: ESTree.Node, node: ESTree.Node) => {
  switch (parent.type) {
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSTypeAssertion":
    case "TSNonNullExpression":
    case "ParenthesizedExpression":
    case "ChainExpression": {
      return parent.expression === node;
    }

    case "ConditionalExpression": {
      return parent.consequent === node || parent.alternate === node;
    }

    case "LogicalExpression": {
      return parent.right === node || parent.operator !== "&&";
    }

    case "SequenceExpression": {
      return parent.expressions.at(-1) === node;
    }

    default: {
      return false;
    }
  }
};

export const unwrap = (node: ESTree.Node): ESTree.Node => {
  switch (node.type) {
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSTypeAssertion":
    case "TSNonNullExpression":
    case "ParenthesizedExpression":
    case "ChainExpression": {
      return unwrap(node.expression);
    }

    default: {
      return node;
    }
  }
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
      return;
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
        return;
      }

      path.push(key);
      current = parent.parent;

      if (current.type !== "ObjectPattern") {
        return;
      }

      continue;
    }

    return;
  }

  return path.toReversed();
};

export interface ImmutableVariableBinding {
  readonly declarator: ESTree.VariableDeclarator;
  readonly init: ESTree.Expression;
  readonly path: readonly string[];
}

export const immutableVariableBinding = (
  source: SourceCode,
  node: NamedNode
): ImmutableVariableBinding | undefined => {
  const binding = bindingOf(source, node);

  if (!binding || binding.defs.length !== 1) {
    return;
  }

  const [def] = binding.defs;

  if (!def || def.node.type !== "VariableDeclarator" || !def.node.init) {
    return;
  }

  const isConst =
    def.node.parent.type === "VariableDeclaration" &&
    def.node.parent.kind === "const";

  const neverReassigned =
    isConst || binding.references.every((ref) => !ref.isWrite() || ref.init);

  if (!neverReassigned) {
    return;
  }

  const path = destructuredPathOf(def.node, def.name);

  if (!path) {
    return;
  }

  return { declarator: def.node, init: def.node.init, path };
};

const effectImportPath = (source: SourceCode, node: NamedNode) => {
  for (const { node: specifier } of bindingOf(source, node)?.defs ?? []) {
    if (
      (specifier.type !== "ImportSpecifier" &&
        specifier.type !== "ImportNamespaceSpecifier") ||
      specifier.parent.type !== "ImportDeclaration" ||
      specifier.parent.importKind === "type"
    ) {
      continue;
    }

    const moduleName = staticStringOf(specifier.parent.source);

    if (!moduleName || !/^effect(?:\/[^/]+)?$/u.test(moduleName)) {
      continue;
    }

    if (specifier.type === "ImportNamespaceSpecifier") {
      return moduleName;
    }

    if (specifier.importKind !== "type") {
      return `${moduleName}/${nameOf(specifier.imported)}`;
    }
  }
};

/** Resolve a runtime Effect export through imports, static members, and immutable aliases. */
export const effectExportPath = (
  source: SourceCode,
  expression: ESTree.Node,
  seen = new Set<ESTree.Node>()
): string | undefined => {
  const node = unwrap(expression);

  if (seen.has(node)) {
    return;
  }

  seen.add(node);

  if (node.type === "MemberExpression") {
    const base = effectExportPath(source, node.object, seen);
    const member = memberName(node);

    return base && member !== undefined ? `${base}/${member}` : undefined;
  }

  if (node.type !== "Identifier") {
    return;
  }

  const imported = effectImportPath(source, node);

  if (imported) {
    return imported;
  }

  const alias = immutableVariableBinding(source, node);
  const base = alias && effectExportPath(source, alias.init, seen);

  return base && alias ? [base, ...alias.path].join("/") : undefined;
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
    return;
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
) => {
  const ref = referencePath(source, expression);

  if (ref?.root.type !== "Identifier") {
    return;
  }

  const [def] = bindingOf(source, ref.root)?.defs ?? [];
  const specifier = def?.node;

  if (
    !specifier ||
    (specifier.type !== "ImportSpecifier" &&
      specifier.type !== "ImportDefaultSpecifier" &&
      specifier.type !== "ImportNamespaceSpecifier")
  ) {
    return;
  }

  const declaration = specifier.parent;

  if (declaration.type !== "ImportDeclaration") {
    return;
  }

  if (
    !allowTypeOnly &&
    (declaration.importKind === "type" ||
      (specifier.type === "ImportSpecifier" && specifier.importKind === "type"))
  ) {
    return;
  }

  const imported =
    specifier.type === "ImportSpecifier"
      ? nameOf(specifier.imported)
      : undefined;

  return {
    module: declaration.source.value,
    path:
      imported && imported !== "default" ? [imported, ...ref.path] : ref.path,
  };
};

// Normalize both `import { Effect } from "effect"` and fine-grained Effect imports.
export const effectMember = (
  source: SourceCode,
  expression: ESTree.Node,
  typeOnly = false
) => {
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
};

export const globalReference = (
  source: SourceCode,
  expression: ESTree.Node
) => {
  const ref = referencePath(source, expression);

  if (ref?.root.type !== "Identifier" || !isUnboundGlobal(source, ref.root)) {
    return;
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

  if (ref?.path.length === 0) {
    return ref.root;
  }
};

export const resolvedCallback = (
  source: SourceCode,
  expression: ESTree.Node
) => {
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
};

const isSyntaxNode = (value: unknown): value is ESTree.Node =>
  Predicate.isObject(value) && Predicate.isString(value["type"]);

export const syntaxChildren = function* syntaxChildren(
  source: SourceCode,
  node: ESTree.Node
) {
  const keys = source.visitorKeys[node.type] ?? [];

  for (const [key, value] of Object.entries(node)) {
    if (!keys.includes(key)) {
      continue;
    }

    if (isSyntaxNode(value)) {
      yield value;
    } else if (Array.isArray(value)) {
      yield* value.filter(isSyntaxNode);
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

export const isGlobalObject = (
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
    if (isUnboundGlobal(source, node, GLOBAL_OBJECTS)) {
      return true;
    }

    const bound = immutableVariableBinding(source, node);

    if (!bound || !isGlobalObject(source, bound.init, seen)) {
      return false;
    }

    return bound.path.every((segment) => GLOBAL_OBJECTS.has(segment));
  }

  if (node.type === "MemberExpression") {
    const prop = memberName(node);

    return (
      prop !== undefined &&
      GLOBAL_OBJECTS.has(prop) &&
      isGlobalObject(source, node.object, seen)
    );
  }

  return false;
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
