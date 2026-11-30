import {
  isArrayBindingPattern,
  isArrayLiteralExpression,
  isBinaryExpression,
  isBindingElement,
  isCallExpression,
  isElementAccessExpression,
  isIdentifier,
  isMethodSignatureDeclaration,
  isObjectBindingPattern,
  isObjectLiteralExpression,
  isParameterDeclaration,
  isPropertyAccessExpression,
  isSpreadAssignment,
  isVariableDeclaration,
  SyntaxKind,
} from "typescript/unstable/ast";
import type { CallExpression, Node } from "typescript/unstable/ast";
import { SignatureKind } from "typescript/unstable/sync";
import type { Checker, Project, Type } from "typescript/unstable/sync";

import { declarationIn, locationOf } from "./architecture-semantic-project.ts";
import type { SemanticFile } from "./architecture-semantic-project.ts";

const snapshotDeclaration =
  /\/xstate\/dist\/declarations\/src\/state\.d\.ts$/iu;

const genericSnapshot = /\/xstate\/dist\/declarations\/src\/types\.d\.ts$/iu;

const machineDeclaration =
  /\/xstate\/dist\/declarations\/src\/StateMachine\.d\.ts$/iu;

const machineFactory =
  /\/xstate\/dist\/declarations\/src\/createMachine\.d\.ts$/iu;

const machineSetup = /\/xstate\/dist\/declarations\/src\/setup\.d\.ts$/iu;
const schemaParser = /\/effect\/dist\/SchemaParser\.d\.ts$/iu;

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
  if (
    isPropertyAccessExpression(node) ||
    isElementAccessExpression(node) ||
    isSpreadAssignment(node)
  ) {
    return node.expression;
  }

  if (
    isVariableDeclaration(node) &&
    (isObjectBindingPattern(node.name) || isArrayBindingPattern(node.name))
  ) {
    return node.initializer ?? node.name;
  }

  if (
    (isParameterDeclaration(node) || isBindingElement(node)) &&
    node.name &&
    (isObjectBindingPattern(node.name) || isArrayBindingPattern(node.name))
  ) {
    return node.name;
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

  const members = parts(checker, apparent).filter(xstateSnapshot);

  // AnyMachineSnapshot is mapped over the four snapshot variants. Its machine
  // property still comes from XState, but it has no concrete owning config.
  return members.length > 0 ? members : [apparent];
};

const createsMachine = (checker: Checker, call: CallExpression) => {
  const signature = checker.getResolvedSignature(call)?.declaration;

  if (!signature) {
    return false;
  }

  if (machineFactory.test(signature.path)) {
    return true;
  }

  const method = machineSetup.test(signature.path)
    ? signature.resolve()
    : undefined;

  return (
    method &&
    isMethodSignatureDeclaration(method) &&
    isIdentifier(method.name) &&
    method.name.text === "createMachine"
  );
};

const machineDirectory = (root: string, node: CallExpression) => {
  const { file } = locationOf(root, node);
  const end = file.lastIndexOf("/machine/");

  if (end !== -1) {
    return file.slice(0, end + "/machine/".length);
  }

  const { parent } = node;

  return parent && isVariableDeclaration(parent) && isIdentifier(parent.name)
    ? legacyDirectories.get(parent.name.text)
    : undefined;
};

const initialSnapshot = (checker: Checker, type: Type) => {
  const getter = checker.getPropertyOfType(type, "getInitialSnapshot");
  const method = getter && checker.getTypeOfSymbol(getter);

  const signature =
    method && checker.getSignaturesOfType(method, SignatureKind.Call)[0];

  return signature && checker.getReturnTypeOfSignature(signature);
};

const machineDirectories = (
  checker: Checker,
  root: string,
  calls: readonly CallExpression[]
) => {
  const types = checker.getTypeAtLocation(calls);
  const owners = new Map<number, Set<string>>();

  for (const [i, node] of calls.entries()) {
    const type = types[i];

    if (
      !type ||
      !(
        type.isIntersectionType() ||
        declarationIn(type.getSymbol(), machineDeclaration)
      ) ||
      !createsMachine(checker, node)
    ) {
      continue;
    }

    const owner = machineDirectory(root, node);
    const snapshot = owner && initialSnapshot(checker, type);

    if (!owner || !snapshot) {
      continue;
    }

    // .provide preserves the snapshot config but cannot register a new owner.
    for (const variant of snapshotParts(checker, snapshot)) {
      const config = configOf(checker, variant);

      if (config !== undefined) {
        const directories = owners.get(config) ?? new Set<string>();
        directories.add(owner);
        owners.set(config, directories);
      }
    }
  }

  return owners;
};

const checksSchema = (checker: Checker, node: Node) => {
  if (!isCallExpression(node)) {
    return false;
  }

  const signature = checker.getResolvedSignature(node);

  return (
    signature?.declaration &&
    schemaParser.test(signature.declaration.path) &&
    checker.getTypePredicateOfSignature(signature)?.parameterIndex === 0
  );
};

export const snapshotReads = (
  project: Project,
  root: string,
  files: readonly SemanticFile[]
) => {
  const { checker } = project;
  const calls = files.flatMap(({ nodes }) => nodes.filter(isCallExpression));
  const owners = machineDirectories(checker, root, calls);

  const sites = files.flatMap(({ nodes }) =>
    nodes.flatMap((node) => {
      const receiver = inspected(node);

      if (receiver) {
        return [{ call: false, node, receiver }];
      }

      const input = isCallExpression(node) ? node.arguments[0] : undefined;

      return input ? [{ call: true, node, receiver: input }] : [];
    })
  );

  const types = checker.getTypeAtLocation(
    sites.map(({ receiver }) => receiver)
  );

  const known = new Map<number, readonly (readonly string[])[]>();

  return sites.flatMap(({ call, node }, i) => {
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

    if (
      ownerDirectories.length === 0 ||
      (call && !checksSchema(checker, node))
    ) {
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
