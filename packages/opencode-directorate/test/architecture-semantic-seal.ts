import assert from "node:assert/strict";

import {
  isAsExpression,
  isBinaryExpression,
  isBindingElement,
  isCallExpression,
  isClassLikeDeclaration,
  isComputedPropertyName,
  isElementAccessExpression,
  isExpressionStatement,
  isIdentifier,
  isMethodDeclaration,
  isNonNullExpression,
  isObjectBindingPattern,
  isObjectLiteralExpression,
  isParameterDeclaration,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isPropertyDeclaration,
  isSatisfiesExpression,
  isShorthandPropertyAssignment,
  isStringLiteralLikeNode,
  isTypeOfExpression,
  isTypeQueryNode,
  isVariableDeclaration,
  isVariableStatement,
  isVoidExpression,
  SyntaxKind,
} from "typescript/unstable/ast";
import type { Identifier, Node } from "typescript/unstable/ast";
import { SignatureKind } from "typescript/unstable/sync";
import type {
  Checker,
  Project,
  Symbol as TsSymbol,
} from "typescript/unstable/sync";

import { locationOf } from "./architecture-semantic-project.ts";
import type { SemanticFile } from "./architecture-semantic-project.ts";

const owners = new Map([
  ["withContainment", ["seal/capture.ts", "seal/coverage.ts"]],
  ["withCustody", ["workflow/review/custody.ts"]],
  ["withDispatches", ["feature/dispatch/settlement.ts"]],
  ["withProtocol", ["feature/report/directive.ts"]],
  ["withShip", ["workflow/review/ship-link.ts"]],
  ["withWindow", ["workflow/review/window.ts"]],
]);

const literalName = (node: Node) =>
  isStringLiteralLikeNode(node) ? node.text : undefined;

const word = (node: Node | undefined) => {
  if (node && isComputedPropertyName(node)) {
    return literalName(node.expression);
  }

  return node && (isIdentifier(node) || isStringLiteralLikeNode(node))
    ? node.text
    : undefined;
};

const isSealFactory = (node: Node): boolean => {
  if (!isCallExpression(node)) {
    return false;
  }

  const [tag] = node.arguments;

  return (
    (tag !== undefined &&
      isStringLiteralLikeNode(tag) &&
      tag.text === "directorate/Seal") ||
    isSealFactory(node.expression)
  );
};

const sealClass = (nodes: readonly Node[]) => {
  const seals = nodes
    .filter(isClassLikeDeclaration)
    .filter((node) =>
      node.heritageClauses?.some((clause) =>
        clause.types.some(({ expression }) => isSealFactory(expression))
      )
    );

  const [seal] = seals;

  assert.ok(
    seals.length === 1 && seal,
    `G4: expected one directorate/Seal schema class, found ${seals.length}`
  );

  return seal;
};

const sealWriters = (checker: Checker, seal: ReturnType<typeof sealClass>) => {
  const writers = new Set<Node>();
  const names = new Set<string>();

  for (const member of seal.members) {
    if (
      (!isMethodDeclaration(member) && !isPropertyDeclaration(member)) ||
      member.modifiers?.some(
        ({ kind }) =>
          kind === SyntaxKind.StaticKeyword ||
          kind === SyntaxKind.PrivateKeyword ||
          kind === SyntaxKind.ProtectedKeyword
      )
    ) {
      continue;
    }

    const name =
      word(member.name) ??
      (isComputedPropertyName(member.name)
        ? checker.getSymbolAtLocation(member.name)?.name
        : undefined);

    // Public callable with<Group> members are the Seal's field-group writers.
    if (!name || !/^with[A-Z]/u.test(name)) {
      continue;
    }

    if (isPropertyDeclaration(member)) {
      const type = checker.getTypeAtLocation(member.name);
      assert.ok(type, `G4: could not resolve directorate/Seal.${name}`);

      if (checker.getSignaturesOfType(type, SignatureKind.Call).length === 0) {
        continue;
      }
    }

    writers.add(member);
    names.add(name);
  }

  const problems = [
    ...owners
      .keys()
      .filter((group) => !names.has(group))
      .map((group) => `G4: directorate/Seal is missing ${group}`),
    ...names
      .values()
      .filter((group) => !owners.has(group))
      .map((group) => `G4: directorate/Seal has unregistered writer ${group}`),
  ];

  assert.ok(problems.length === 0, problems.join("\n"));

  return writers;
};

const unwrapUse = (node: Node): Node => {
  const { parent } = node;

  return parent &&
    (isParenthesizedExpression(parent) ||
      isAsExpression(parent) ||
      isNonNullExpression(parent) ||
      isSatisfiesExpression(parent)) &&
    parent.expression === node
    ? unwrapUse(parent)
    : node;
};

const invocation = (node: Node) => {
  const { parent } = node;

  return parent && isCallExpression(parent) && parent.expression === node
    ? parent
    : undefined;
};

const functionMethod = (node: Node) => {
  const { parent } = node;

  if (
    parent &&
    (isPropertyAccessExpression(parent) || isElementAccessExpression(parent)) &&
    parent.expression === node
  ) {
    const name = isPropertyAccessExpression(parent)
      ? parent.name.text
      : literalName(parent.argumentExpression);

    const call = invocation(unwrapUse(parent));

    if (name && call) {
      return { call, name };
    }
  }
};

const neutral = (node: Node) => {
  const { parent } = node;

  return (
    parent &&
    (isTypeQueryNode(parent) ||
      isTypeOfExpression(parent) ||
      isVoidExpression(parent) ||
      isExpressionStatement(parent))
  );
};

const ownedAlias = (node: Node) => {
  if (isBindingElement(node)) {
    return node.name && isIdentifier(node.name) ? node.name : undefined;
  }

  const { parent } = node;

  return parent &&
    isVariableDeclaration(parent) &&
    parent.initializer === node &&
    isIdentifier(parent.name)
    ? parent.name
    : undefined;
};

const exported = (name: Identifier) => {
  for (let node: Node | undefined = name.parent; node; node = node.parent) {
    if (isVariableStatement(node)) {
      return node.modifiers?.some(
        ({ kind }) => kind === SyntaxKind.ExportKeyword
      );
    }

    if (isParameterDeclaration(node)) {
      return false;
    }
  }

  return false;
};

const staysLocal = (checker: Checker, node: Node): boolean => {
  const use = unwrapUse(node);
  const method = functionMethod(use);

  if (
    invocation(use) ||
    neutral(use) ||
    method?.name === "call" ||
    method?.name === "apply"
  ) {
    return true;
  }

  if (method?.name === "bind") {
    return staysLocal(checker, method.call);
  }

  const alias = ownedAlias(use);
  const symbol = alias && checker.getSymbolAtLocation(alias);

  return Boolean(
    alias &&
    symbol &&
    !exported(alias) &&
    checker
      .getReferencesToSymbolInFile(alias.getSourceFile().fileName, symbol)
      .every((ref) => {
        const reference = ref.resolve();

        return (
          reference === alias ||
          (reference !== undefined && staysLocal(checker, reference))
        );
      })
  );
};

const destructures = (
  node: Node
): { key: string | undefined; node: Node; receiver: Node }[] => {
  if (isBindingElement(node) && isObjectBindingPattern(node.parent)) {
    return [
      {
        key: word(node.propertyName ?? node.name),
        node,
        receiver: node.parent,
      },
    ];
  }

  if (
    isBinaryExpression(node) &&
    node.operatorToken.kind === SyntaxKind.EqualsToken &&
    isObjectLiteralExpression(node.left)
  ) {
    return node.left.properties.flatMap((property) =>
      isPropertyAssignment(property) || isShorthandPropertyAssignment(property)
        ? [{ key: word(property.name), node: property, receiver: node.right }]
        : []
    );
  }

  return [];
};

export const sealWrites = (
  project: Project,
  root: string,
  files: readonly SemanticFile[]
) => {
  const { checker } = project;
  const nodes = files.flatMap((file) => file.nodes);
  const writers = sealWriters(checker, sealClass(nodes));

  const reads = nodes
    .filter(isPropertyAccessExpression)
    .filter(({ name }) => owners.has(name.text));

  const symbols = checker.getSymbolAtLocation(reads.map(({ name }) => name));

  // Count a raw writer at its acquisition, not again at each downstream invocation.
  const uses: { node: Node; symbols: (TsSymbol | undefined)[] }[] = reads.map(
    (node, index) => ({
      node,
      symbols: [symbols[index]],
    })
  );

  const indexReads = nodes.filter(isElementAccessExpression);

  const indexTypes = checker.getTypeAtLocation(
    indexReads.map(({ argumentExpression }) => argumentExpression)
  );

  const selections = [
    ...nodes
      .flatMap(destructures)
      .flatMap(({ key, node, receiver }) =>
        key && owners.has(key) ? [{ keys: [key], node, receiver }] : []
      ),
    ...indexReads.flatMap((node, i) => {
      const type = indexTypes[i];
      const parts = type?.isUnionType() ? type.getTypes() : [type];

      const keys = parts.flatMap((key) =>
        key?.isStringLiteralType() && owners.has(key.value) ? [key.value] : []
      );

      return keys.length > 0 ? [{ keys, node, receiver: node.expression }] : [];
    }),
  ];

  const receivers = checker.getTypeAtLocation(
    selections.map(({ receiver }) => receiver)
  );

  for (const [i, { keys, node }] of selections.entries()) {
    const type = receivers[i];

    if (type) {
      uses.push({
        node,
        symbols: keys.map((key) => checker.getPropertyOfType(type, key)),
      });
    }
  }

  return uses.flatMap(({ node, symbols: candidates }) => {
    const at = locationOf(root, node);

    return candidates.flatMap((symbol) => {
      const owner = symbol && owners.get(symbol.name);

      if (
        !symbol ||
        !owner ||
        !symbol.declarations.some((handle) => {
          const declaration = handle.resolve();

          return declaration !== undefined && writers.has(declaration);
        }) ||
        neutral(unwrapUse(node))
      ) {
        return [];
      }

      return [
        {
          ...at,
          allowed: owner.includes(at.file) && staysLocal(checker, node),
          operation: symbol.name,
          owner: owner.join(", "),
        },
      ];
    });
  });
};
