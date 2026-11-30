import {
  isArrayBindingPattern,
  isArrayLiteralExpression,
  isArrowFunction,
  isAsExpression,
  isAwaitExpression,
  isBinaryExpression,
  isBindingElement,
  isBlock,
  isCallExpression,
  isConditionalExpression,
  isElementAccessExpression,
  isExportAssignment,
  isFunctionDeclaration,
  isFunctionExpression,
  isFunctionLikeDeclaration,
  isIdentifier,
  isMethodSignatureDeclaration,
  isNonNullExpression,
  isObjectBindingPattern,
  isObjectLiteralExpression,
  isParameterDeclaration,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isReturnStatement,
  isSatisfiesExpression,
  isShorthandPropertyAssignment,
  isSpreadAssignment,
  isStringLiteral,
  isVariableDeclaration,
  isVariableDeclarationList,
  isVariableStatement,
  isYieldExpression,
  SyntaxKind,
} from "typescript/unstable/ast";
import type { CallExpression, Node } from "typescript/unstable/ast";
import { SignatureKind, SymbolFlags } from "typescript/unstable/sync";
import type {
  Checker,
  Project,
  Signature,
  Symbol as TsSymbol,
  Type,
} from "typescript/unstable/sync";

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

type Directories = readonly (readonly string[])[];

type SnapshotType = (type: Type | undefined) => Directories;

const owns = (directories: Directories, file: string) =>
  directories.length > 0 &&
  directories.every(
    (dirs) => dirs.length === 1 && file.startsWith(dirs[0] ?? "")
  );

const snapshotOwners = (dirs: Directories) => [...new Set(dirs.flat())];

const transparent = (node: Node): Node =>
  isParenthesizedExpression(node) ||
  isAsExpression(node) ||
  isNonNullExpression(node) ||
  isSatisfiesExpression(node)
    ? transparent(node.expression)
    : node;

const unalias = (checker: Checker, symbol: TsSymbol | undefined) =>
  symbol?.flags === SymbolFlags.Alias
    ? checker.getAliasedSymbol(symbol)
    : symbol;

const valueSymbol = (checker: Checker, node: Node) => {
  if (isShorthandPropertyAssignment(node)) {
    return checker.getShorthandAssignmentValueSymbol(node);
  }

  return checker.getSymbolAtLocation(
    isPropertyAccessExpression(node) ? node.name : node
  );
};

const immutableInitializer = (value: Node | undefined) => {
  if (value && isVariableDeclaration(value) && value.initializer) {
    const { parent } = value;

    if (
      parent &&
      isVariableDeclarationList(parent) &&
      /^const\b/u.test(parent.getText())
    ) {
      return value.initializer;
    }
  }
};

const resolvedValue = (
  checker: Checker,
  input: Node,
  seen = new Set<number>()
): Node => {
  const node = transparent(input);

  if (
    !isIdentifier(node) &&
    !isPropertyAccessExpression(node) &&
    !isShorthandPropertyAssignment(node)
  ) {
    return node;
  }

  const symbol = unalias(checker, valueSymbol(checker, node));

  if (!symbol || seen.has(symbol.id)) {
    return node;
  }

  seen.add(symbol.id);
  const value = symbol.valueDeclaration?.resolve();
  const initializer = immutableInitializer(value);

  if (initializer) {
    return resolvedValue(checker, initializer, seen);
  }

  return value &&
    (isParameterDeclaration(value) || isFunctionDeclaration(value))
    ? value
    : node;
};

const selectorOwner = (
  checker: Checker,
  root: string,
  snapshotType: SnapshotType,
  input: Node,
  index: number
) => {
  const value = resolvedValue(checker, input);

  if (
    !isArrowFunction(value) &&
    !isFunctionExpression(value) &&
    !isFunctionDeclaration(value)
  ) {
    return;
  }

  const { file } = locationOf(root, value);

  const directory = file.endsWith("/machine/selectors.ts")
    ? file.slice(0, -"selectors.ts".length)
    : undefined;

  if (!directory) {
    return;
  }

  const site = isFunctionDeclaration(value) ? value : value.parent;

  const name =
    site && (isFunctionDeclaration(site) || isVariableDeclaration(site))
      ? site.name
      : undefined;

  const symbol = name && checker.getSymbolAtLocation(name);
  const module = checker.getSymbolAtLocation(value.getSourceFile());
  const signature = checker.getSignatureFromDeclaration(value);

  return symbol &&
    module &&
    signature &&
    checker
      .getExportsOfModule(module)
      .some((entry) => unalias(checker, entry)?.id === symbol.id) &&
    owns(snapshotType(checker.getParameterType(signature, index)), file) &&
    snapshotType(checker.getReturnTypeOfSignature(signature)).length === 0
    ? directory
    : undefined;
};

const signatureKey = (signature: Signature | undefined) => {
  const declaration = signature?.declaration;

  return declaration && `${declaration.path}:${declaration.index}`;
};

const parameterPath = (
  checker: Checker,
  input: Node
): { declaration: Node; names: readonly string[] } | undefined => {
  const value = resolvedValue(checker, input);

  if (isParameterDeclaration(value) && value.type) {
    return { declaration: value, names: [] };
  }

  if (isPropertyAccessExpression(value)) {
    const path = parameterPath(checker, value.expression);

    return path && { ...path, names: [...path.names, value.name.text] };
  }
};

const parameterIndex = (value: Node | undefined, boundary: Node) =>
  value && isParameterDeclaration(value) && isFunctionLikeDeclaration(boundary)
    ? boundary.parameters.indexOf(value)
    : -1;

const field = (
  input: Node | undefined,
  names: readonly string[]
): Node | undefined => {
  const [name, ...rest] = names;

  if (!input || name === undefined) {
    return input;
  }

  const value = transparent(input);

  if (!isObjectLiteralExpression(value)) {
    return undefined;
  }

  const member = value.properties.find(
    (item) =>
      (isPropertyAssignment(item) || isShorthandPropertyAssignment(item)) &&
      (isIdentifier(item.name) || isStringLiteral(item.name)) &&
      item.name.text === name
  );

  return (
    member &&
    field(isPropertyAssignment(member) ? member.initializer : member, rest)
  );
};

const fieldType = (
  checker: Checker,
  type: Type | undefined,
  names: readonly string[]
) => {
  let value = type;

  for (const name of names) {
    const symbol = value && checker.getPropertyOfType(value, name);
    value = symbol && checker.getTypeOfSymbol(symbol);
  }

  return value && (checker.getNonNullableType(value) ?? value);
};

const exportedInitializer = (node: Node) => {
  if (isVariableDeclaration(node) && node.initializer) {
    const statement = node.parent?.parent;

    if (
      statement &&
      isVariableStatement(statement) &&
      statement.modifiers?.some(
        (modifier) => modifier.kind === SyntaxKind.ExportKeyword
      )
    ) {
      return node.initializer;
    }
  }
};

const published = (node: Node): readonly Node[] => {
  if (isArrowFunction(node) && !isBlock(node.body)) {
    return [node.body];
  }

  if (
    isReturnStatement(node) ||
    isYieldExpression(node) ||
    isExportAssignment(node)
  ) {
    return node.expression ? [node.expression] : [];
  }

  if (isPropertyAssignment(node) || isShorthandPropertyAssignment(node)) {
    return [isPropertyAssignment(node) ? node.initializer : node.name];
  }

  const initializer = exportedInitializer(node);

  if (initializer) {
    return [initializer];
  }

  if (
    isBinaryExpression(node) &&
    node.operatorToken.kind === SyntaxKind.EqualsToken &&
    (isPropertyAccessExpression(node.left) ||
      isElementAccessExpression(node.left))
  ) {
    return [node.right];
  }

  return isArrayLiteralExpression(node) ? node.elements : [];
};

const snapshotOperands = (node: Node): readonly Node[] => {
  const value = transparent(node);

  if (isConditionalExpression(value)) {
    return [
      ...snapshotOperands(value.whenTrue),
      ...snapshotOperands(value.whenFalse),
    ];
  }

  if (
    isBinaryExpression(value) &&
    [
      SyntaxKind.BarBarToken,
      SyntaxKind.AmpersandAmpersandToken,
      SyntaxKind.QuestionQuestionToken,
    ].includes(value.operatorToken.kind)
  ) {
    return [...snapshotOperands(value.left), ...snapshotOperands(value.right)];
  }

  return isIdentifier(value) ||
    isPropertyAccessExpression(value) ||
    isElementAccessExpression(value) ||
    isCallExpression(value) ||
    isAwaitExpression(value) ||
    isYieldExpression(value)
    ? [value]
    : [];
};

interface SnapshotCall {
  readonly node: CallExpression;
  readonly receiver: Node;
  readonly argument: number;
  readonly directories: Directories;
}

const sameObject = (checker: Checker, call: CallExpression) => {
  const target = resolvedValue(checker, call.expression);

  if (!isPropertyAccessExpression(target) || target.name.text !== "is") {
    return false;
  }

  const object = resolvedValue(checker, target.expression);
  const symbol = checker.getSymbolAtLocation(object);
  const signature = checker.getResolvedSignature(call);

  return (
    symbol?.name === "Object" &&
    declarationIn(symbol, /\/lib\/lib\.es5\.d\.ts$/iu) &&
    /\/lib\/lib\.es2015\.core\.d\.ts$/iu.test(
      signature?.declaration?.path ?? ""
    )
  );
};

interface SelectorSlot {
  readonly boundary: string;
  readonly parameter: number;
  readonly names: readonly string[];
  readonly argument: number;
  readonly fromInput: number;
}

const forwardedSlot = (
  checker: Checker,
  snapshotType: SnapshotType,
  site: SnapshotCall,
  signature: Signature | undefined
): SelectorSlot | undefined => {
  const path = parameterPath(checker, site.node.expression);
  const fn = path?.declaration.parent;

  if (
    !path ||
    !fn ||
    !signature ||
    snapshotType(
      checker.getParameterType(
        signature.getTarget() ?? signature,
        site.argument
      )
    ).length === 0
  ) {
    return undefined;
  }

  const boundary = signatureKey(checker.getSignatureFromDeclaration(fn));
  const parameter = parameterIndex(path.declaration, fn);

  return boundary && parameter >= 0
    ? {
        argument: site.argument,
        boundary,
        fromInput: parameterIndex(resolvedValue(checker, site.receiver), fn),
        names: path.names,
        parameter,
      }
    : undefined;
};

const slotSelection = (
  checker: Checker,
  root: string,
  snapshotType: SnapshotType,
  call: CallExpression,
  signature: Signature,
  slot: SelectorSlot
) => {
  const value = field(call.arguments[slot.parameter], slot.names);

  const type = fieldType(
    checker,
    checker.getParameterType(signature, slot.parameter),
    slot.names
  );

  const select =
    type && checker.getSignaturesOfType(type, SignatureKind.Call)[0];

  const expected = select && checker.getParameterType(select, slot.argument);

  const expectedDirectories = snapshotType(expected);
  const directories = snapshotOwners(expectedDirectories);

  const owner =
    value && selectorOwner(checker, root, snapshotType, value, slot.argument);

  return {
    directories,
    owner: owner && owns(expectedDirectories, owner) ? owner : undefined,
  };
};

const checkedForwarding = (
  checker: Checker,
  root: string,
  snapshotType: SnapshotType,
  calls: readonly CallExpression[],
  reads: readonly SnapshotCall[]
) => {
  const forwarded = new Map<SnapshotCall, SelectorSlot>();

  for (const read of reads) {
    if (!owns(read.directories, locationOf(root, read.node).file)) {
      const slot = forwardedSlot(
        checker,
        snapshotType,
        read,
        checker.getResolvedSignature(read.node)
      );

      if (slot) {
        forwarded.set(read, slot);
      }
    }
  }

  const byBoundary = Map.groupBy(forwarded.values(), (slot) => slot.boundary);
  const checked = new Set<string>();
  const unsafe = new Map<CallExpression, readonly string[]>();
  const forwardedInputs = new Map<CallExpression, Map<number, string>>();

  // shortcut: direct resolved calls bind selector slots; follow callable values
  // through containers if Offices start registering their methods as callbacks.
  for (const call of byBoundary.size > 0 ? calls : []) {
    const signature = checker.getResolvedSignature(call);
    const boundary = signatureKey(signature);
    const slots = boundary && byBoundary.get(boundary);

    if (!signature || !boundary || !slots) {
      continue;
    }

    checked.add(boundary);

    const selections = slots.map((slot) =>
      slotSelection(checker, root, snapshotType, call, signature, slot)
    );

    if (selections.some(({ owner }) => !owner)) {
      unsafe.set(call, [
        ...new Set(selections.flatMap(({ directories }) => directories)),
      ]);
      continue;
    }

    const inputs = new Map<number, string>();

    for (const [i, slot] of slots.entries()) {
      const owner = selections[i]?.owner;

      if (owner && slot.fromInput >= 0) {
        inputs.set(slot.fromInput, owner);
      }
    }

    forwardedInputs.set(call, inputs);
  }

  return {
    permits: (site: SnapshotCall) => {
      const slot = forwarded.get(site);
      const inputOwner = forwardedInputs.get(site.node)?.get(site.argument);

      return (
        (slot && checked.has(slot.boundary)) ||
        (inputOwner && owns(site.directories, inputOwner))
      );
    },
    unsafe,
  };
};

const readRow = (root: string, node: Node, directories: Directories) => {
  const at = locationOf(root, node);

  return {
    ...at,
    allowed: owns(directories, at.file),
    snapshotOwners: snapshotOwners(directories),
  };
};

export const snapshotReads = (
  project: Project,
  root: string,
  files: readonly SemanticFile[]
) => {
  const { checker } = project;
  const calls = files.flatMap(({ nodes }) => nodes.filter(isCallExpression));
  const owners = machineDirectories(checker, root, calls);
  const known = new Map<number, Directories>();

  const snapshotType: SnapshotType = (type) => {
    if (!type) {
      return [];
    }

    const dirs =
      known.get(type.id) ??
      snapshotParts(checker, type).map((part) => [
        ...(owners.get(configOf(checker, part) ?? -1) ?? []),
      ]);

    known.set(type.id, dirs);

    return dirs;
  };

  const sites = files.flatMap(({ nodes }) =>
    nodes.flatMap((node) => {
      const read = inspected(node);

      return (
        read ? [transparent(read)] : published(node).flatMap(snapshotOperands)
      ).map((receiver) => ({ node, receiver }));
    })
  );

  const types = checker.getTypeAtLocation(
    sites.map(({ receiver }) => receiver)
  );

  const args = calls.flatMap((node) =>
    node.arguments.flatMap((input, argument) =>
      snapshotOperands(input).map((receiver) => ({ argument, node, receiver }))
    )
  );

  const argTypes = checker.getTypeAtLocation(
    args.map(({ receiver }) => receiver)
  );

  const reads = args.flatMap((site, i) => {
    const directories = snapshotType(argTypes[i]);

    return directories.length > 0 ? [{ ...site, directories }] : [];
  });

  const forwarding = checkedForwarding(
    checker,
    root,
    snapshotType,
    calls,
    reads
  );

  return [
    ...sites.flatMap(({ node }, i) => {
      const directories = snapshotType(types[i]);

      return directories.length > 0 ? [readRow(root, node, directories)] : [];
    }),
    ...reads.flatMap((site) => {
      if (forwarding.unsafe.has(site.node) || forwarding.permits(site)) {
        return [];
      }

      const owner = selectorOwner(
        checker,
        root,
        snapshotType,
        site.node.expression,
        site.argument
      );

      return (owner && owns(site.directories, owner)) ||
        sameObject(checker, site.node)
        ? []
        : [readRow(root, site.node, site.directories)];
    }),
    ...[...forwarding.unsafe].map(([node, dirs]) => ({
      ...locationOf(root, node),
      allowed: false,
      snapshotOwners: dirs,
    })),
  ];
};
