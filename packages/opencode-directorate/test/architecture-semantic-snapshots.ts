import {
  isArrayBindingPattern,
  isArrayLiteralExpression,
  isBinaryExpression,
  isCallExpression,
  isElementAccessExpression,
  isIdentifier,
  isObjectBindingPattern,
  isObjectLiteralExpression,
  isParameterDeclaration,
  isPropertyAccessExpression,
  isVariableDeclaration,
  SyntaxKind,
} from "typescript/unstable/ast";
import type { Node } from "typescript/unstable/ast";
import { SignatureKind } from "typescript/unstable/sync";
import type { Checker, Project, Type } from "typescript/unstable/sync";

import { declarationIn, locationOf } from "./architecture-semantic-project.ts";
import type { SemanticFile } from "./architecture-semantic-project.ts";

const snapshotDeclaration =
  /\/xstate\/dist\/declarations\/src\/state\.d\.ts$/iu;

const genericSnapshot = /\/xstate\/dist\/declarations\/src\/types\.d\.ts$/iu;
const legacyLiveness = /\/platform\/(?:mailroom|station)\.ts$/u;

const legacyDirectories = new Map([
  ["activationMachine", "platform/activation/machine/"],
  ["bindingMachine", "workflow/review/binding/machine/"],
  ["holdingMachine", "records/lease/machine/"],
  ["observerMachine", "workflow/review/observer/machine/"],
  ["pumpMachine", "platform/pump/machine/"],
  ["reviewMachine", "workflow/review/machine/"],
  ["settlement", "feature/dispatch/machine/"],
  ["shipMachine", "workflow/ship/machine/"],
  ["stationMachine", "platform/station/machine/"],
]);

const inspected = (node: Node): Node | undefined => {
  if (isPropertyAccessExpression(node) || isElementAccessExpression(node)) {
    return node.expression;
  }

  if (
    isVariableDeclaration(node) &&
    (isObjectBindingPattern(node.name) || isArrayBindingPattern(node.name))
  ) {
    return node.initializer;
  }

  if (
    isParameterDeclaration(node) &&
    (isObjectBindingPattern(node.name) || isArrayBindingPattern(node.name))
  ) {
    return node.type ?? node.name;
  }

  if (
    isBinaryExpression(node) &&
    node.operatorToken.kind === SyntaxKind.EqualsToken &&
    (isObjectLiteralExpression(node.left) ||
      isArrayLiteralExpression(node.left))
  ) {
    return node.right;
  }
};

const parts = (checker: Checker, type: Type): readonly Type[] => {
  if (type.isUnionType() || type.isIntersectionType()) {
    return type.getTypes().flatMap((member) => parts(checker, member));
  }

  if (
    type.isTypeParameter() ||
    type.isConditionalType() ||
    type.isIndexedAccessType()
  ) {
    const constraint = checker.getBaseConstraintOfType(type);

    if (constraint && constraint.id !== type.id) {
      return parts(checker, constraint);
    }
  }

  return [type];
};

const xstateSnapshot = (type: Type) =>
  declarationIn(type.getSymbol(), snapshotDeclaration);

const snapshotAlias = (type: Type) => {
  const alias = type.getAliasSymbol();

  return (
    alias &&
    ["Snapshot", "SnapshotFrom"].includes(alias.name) &&
    declarationIn(alias, genericSnapshot)
  );
};

const configOf = (checker: Checker, type: Type) =>
  type.isTypeReference() ? checker.getTypeArguments(type)[7]?.id : undefined;

const snapshotParts = (checker: Checker, type: Type): readonly Type[] => {
  if (xstateSnapshot(type)) {
    return [type];
  }

  if (
    type.isTypeParameter() ||
    type.isConditionalType() ||
    type.isIndexedAccessType()
  ) {
    const constraint = checker.getBaseConstraintOfType(type);

    if (constraint && constraint.id !== type.id) {
      const constrained = snapshotParts(checker, constraint);

      if (constrained.length > 0) {
        return constrained;
      }
    }
  }

  const apparent = checker.getNonNullableType(type) ?? type;

  if (
    !declarationIn(
      checker.getPropertyOfType(apparent, "machine"),
      snapshotDeclaration
    )
  ) {
    return snapshotAlias(type) ? [type] : [];
  }

  return parts(checker, apparent).filter(xstateSnapshot);
};

const machineDirectories = (
  checker: Checker,
  root: string,
  files: readonly SemanticFile[]
) => {
  const declarations = files.flatMap(({ nodes }) =>
    nodes.flatMap((node) =>
      isVariableDeclaration(node) &&
      isIdentifier(node.name) &&
      node.initializer &&
      isCallExpression(node.initializer) &&
      isPropertyAccessExpression(node.initializer.expression) &&
      node.initializer.expression.name.text === "createMachine"
        ? [node]
        : []
    )
  );

  const types = checker.getTypeAtLocation(
    declarations.map((node) => node.name)
  );

  const owners = new Map<number, Set<string>>();

  for (const [i, node] of declarations.entries()) {
    const type = types[i];

    if (!type) {
      continue;
    }

    const getter = checker.getPropertyOfType(type, "getInitialSnapshot");
    const getterType = getter && checker.getTypeOfSymbol(getter);

    const signature =
      getterType &&
      checker.getSignaturesOfType(getterType, SignatureKind.Call)[0];

    const snapshot = signature && checker.getReturnTypeOfSignature(signature);

    if (!snapshot || snapshotParts(checker, snapshot).length === 0) {
      continue;
    }

    const { file } = locationOf(root, node);
    const end = file.lastIndexOf("/machine/");

    const owner =
      end === -1
        ? isIdentifier(node.name) && legacyDirectories.get(node.name.text)
        : file.slice(0, end + "/machine/".length);

    if (!owner) {
      continue;
    }

    for (const member of parts(checker, snapshot)) {
      const config = configOf(checker, member);

      if (config !== undefined) {
        const directories = owners.get(config) ?? new Set<string>();
        directories.add(owner);
        owners.set(config, directories);
      }
    }
  }

  return owners;
};

export const snapshotReads = (
  project: Project,
  root: string,
  files: readonly SemanticFile[]
) => {
  const { checker } = project;
  const owners = machineDirectories(checker, root, files);

  const sites = files.flatMap(({ nodes }) =>
    nodes.flatMap((node) => {
      const receiver = inspected(node);

      return receiver ? [{ node, receiver }] : [];
    })
  );

  const liveness = files.flatMap(({ nodes }) =>
    nodes.flatMap((node) =>
      isCallExpression(node) &&
      isIdentifier(node.expression) &&
      node.expression.text === "isActive" &&
      node.arguments[0]
        ? [{ node, receiver: node.arguments[0] }]
        : []
    )
  );

  const symbols = checker.getSymbolAtLocation(
    liveness.map(({ node }) => node.expression)
  );

  for (const [i, site] of liveness.entries()) {
    if (declarationIn(symbols[i], legacyLiveness)) {
      sites.push(site);
    }
  }

  const types = checker.getTypeAtLocation(
    sites.map(({ receiver }) => receiver)
  );

  const known = new Map<number, readonly (readonly string[])[]>();

  return sites.flatMap(({ node }, i) => {
    const type = types[i];

    if (!type) {
      return [];
    }

    const ownerDirectories =
      known.get(type.id) ??
      snapshotParts(checker, type).map((member) => [
        ...(owners.get(configOf(checker, member) ?? -1) ?? []),
      ]);

    known.set(type.id, ownerDirectories);

    if (ownerDirectories.length === 0) {
      return [];
    }

    const at = locationOf(root, node);

    return [
      {
        ...at,
        allowed: ownerDirectories.every(
          (dirs) =>
            dirs.length === 1 && dirs.some((dir) => at.file.startsWith(dir))
        ),
        snapshotOwners: [...new Set(ownerDirectories.flat())],
      },
    ];
  });
};
