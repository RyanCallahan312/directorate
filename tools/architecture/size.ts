import path from "node:path";

import { SyntaxKind } from "typescript/unstable/ast";
import type {
  CallExpression,
  Expression,
  Node,
  ObjectLiteralElementLike,
  ObjectLiteralExpression,
  SourceFile,
} from "typescript/unstable/ast";
import * as ast from "typescript/unstable/ast/is";
import { SignatureKind, SymbolFlags } from "typescript/unstable/sync";
import type {
  Checker,
  Project,
  Symbol as TsSymbol,
  Type,
} from "typescript/unstable/sync";

type SizeGate = "L1" | "L2" | "L3" | "L4";

export const verifyProjectSources = (
  project: Project,
  packageRoot: string,
  actual: readonly string[]
) => {
  const expected = new Set(actual);

  const typed = new Set(
    project.program
      .getSourceFileNames()
      .map((file) => path.relative(packageRoot, file).split(path.sep).join("/"))
      .filter((file) => /^src\/.+\.(?:[cm]?ts|tsx)$/u.test(file))
  );

  const missing = actual.filter((file) => !typed.has(file));
  const unexpected = [...typed].filter((file) => !expected.has(file));

  if (missing.length > 0 || unexpected.length > 0) {
    throw new Error(
      [
        "TS7 project source inventory differs from the production tree:",
        ...missing.map((file) => `  ${file}: missing from the project`),
        ...unexpected.map((file) => `  ${file}: missing from the tree`),
      ].join("\n")
    );
  }
};

const unwrap = (node: Expression): Expression =>
  ast.isParenthesizedExpression(node) ||
  ast.isAsExpression(node) ||
  ast.isSatisfiesExpression(node) ||
  ast.isNonNullExpression(node)
    ? unwrap(node.expression)
    : node;

export const sourcePoint = (source: SourceFile, node: Node) => {
  const { line, character } = source.getLineAndCharacterOfPosition(
    node.getStart()
  );

  return { column: character + 1, line: line + 1 };
};

const staticName = (name: Node) => {
  if (
    ast.isIdentifier(name) ||
    ast.isStringLiteral(name) ||
    ast.isNumericLiteral(name)
  ) {
    return name.text;
  }

  if (
    ast.isComputedPropertyName(name) &&
    ast.isStringLiteral(name.expression)
  ) {
    return name.expression.text;
  }
};

const tokenOf = (expression: Expression) => {
  const value = unwrap(expression);

  if (ast.isPropertyAccessExpression(value)) {
    return value.name;
  }

  return ast.isElementAccessExpression(value) &&
    ast.isStringLiteral(value.argumentExpression)
    ? value.argumentExpression
    : value;
};

export const unalias = ({ checker }: Project, symbol: TsSymbol | undefined) =>
  symbol?.flags === SymbolFlags.Alias
    ? checker.getAliasedSymbol(symbol)
    : symbol;

const originMatches = (symbol: TsSymbol, pattern: RegExp) =>
  symbol.declarations.some(({ path: source }) => pattern.test(source));

const xstate = /\/node_modules\/(?:xstate|@xstate\/effect)\//u;

const xstateSetup =
  /\/node_modules\/(?:xstate\/.*\/setup|@xstate\/effect\/.*\/setupEffect)\.d\.ts$/iu;

const context = /\/node_modules\/effect\/(?:dist|src)\/Context\.[\w.]+$/iu;

const effect =
  /\/node_modules\/effect\/(?:dist|src)\/(?:Effect|Stream)\.[\w.]+$/iu;

const host = /\/node_modules\/@opencode\/plugin\//u;

const machineNames = new Set([
  "setup",
  "setupEffect",
  "createMachine",
  "createStateConfig",
  "extend",
]);

const importedMachineNames = (source: SourceFile) =>
  source.statements.flatMap((statement) => {
    if (!ast.isImportDeclaration(statement)) {
      return [];
    }

    const bindings = statement.importClause?.namedBindings;

    return bindings && ast.isNamedImports(bindings)
      ? bindings.elements.flatMap(({ name, propertyName }) =>
          propertyName && machineNames.has(propertyName.text) ? [name.text] : []
        )
      : [];
  });

const walk = (node: Node, visit: (node: Node) => void): void => {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
};

const isSetupExtension = (symbol: TsSymbol) =>
  symbol.name === "extend" && originMatches(symbol, xstateSetup);

const inspect = (project: Project, source: SourceFile) => {
  const candidates = new Set([
    ...machineNames,
    ...importedMachineNames(source),
  ]);

  const machines: CallExpression[] = [];
  const regions: CallExpression[] = [];
  const setups: CallExpression[] = [];

  walk(source, (node) => {
    if (!ast.isCallExpression(node)) {
      return;
    }

    const token = tokenOf(node.expression);
    const name = staticName(token);

    if (!name || !candidates.has(name)) {
      return;
    }

    const symbol = unalias(project, project.checker.getSymbolAtLocation(token));

    if (!symbol || !originMatches(symbol, xstate)) {
      return;
    }

    if (symbol.name === "createMachine") {
      machines.push(node);
    } else if (symbol.name === "createStateConfig") {
      regions.push(node);
    } else if (
      symbol.name === "setup" ||
      symbol.name === "setupEffect" ||
      isSetupExtension(symbol)
    ) {
      setups.push(node);
    }
  });

  return { machines, regions, setups };
};

const isFunction = (node: Node) =>
  ast.isFunctionDeclaration(node) ||
  ast.isArrowFunction(node) ||
  ast.isFunctionExpression(node) ||
  ast.isMethodDeclaration(node) ||
  ast.isConstructorDeclaration(node) ||
  ast.isGetAccessorDeclaration(node) ||
  ast.isSetAccessorDeclaration(node);

const binder = (project: Project, node: Node) => {
  const symbol = unalias(project, project.checker.getSymbolAtLocation(node));

  return (symbol?.valueDeclaration ?? symbol?.declarations[0])?.resolve(
    project
  );
};

const propertyName = (property: ObjectLiteralElementLike) =>
  ast.isSpreadAssignment(property) ? undefined : staticName(property.name);

const propertyValue = (root: ObjectLiteralExpression, name: string) =>
  root.properties.find((property) => propertyName(property) === name);

const expressionOf = (node: Node | undefined): Expression | undefined => {
  if (!node) {
    return;
  }

  if (ast.isPropertyAssignment(node) || ast.isVariableDeclaration(node)) {
    return node.initializer && ast.isExpression(node.initializer)
      ? node.initializer
      : undefined;
  }
};

const propertyExpression = (project: Project, property: Node) => {
  if (ast.isShorthandPropertyAssignment(property)) {
    const symbol = project.checker.getShorthandAssignmentValueSymbol(property);
    const resolved = unalias(project, symbol);

    return expressionOf(
      (resolved?.valueDeclaration ?? resolved?.declarations[0])?.resolve(
        project
      )
    );
  }

  return expressionOf(property);
};

const returnedExpression = (binding: Node | undefined) => {
  const initializer = expressionOf(binding);
  const value = initializer ? unwrap(initializer) : binding;

  if (!value || !isFunction(value) || !value.body) {
    return;
  }

  const { body } = value;

  if (ast.isBlock(body)) {
    return body.statements.length === 1
      ? body.statements.find(ast.isReturnStatement)?.expression
      : undefined;
  }

  return body;
};

const unwrapConfig = (expression: Expression): Expression => {
  const value = unwrap(expression);

  return ast.isTypeAssertion(value) ? unwrapConfig(value.expression) : value;
};

const literalConfig = (argument: Expression | undefined) => {
  const value = argument && unwrapConfig(argument);

  return value && ast.isObjectLiteralExpression(value) ? value : undefined;
};

const resolveState = (
  project: Project,
  value: Expression | undefined,
  regions: ReadonlySet<CallExpression>,
  seen = new Set<Node>()
): { config: ObjectLiteralExpression; file?: string } | undefined => {
  const expression = value && unwrapConfig(value);

  if (!expression || seen.has(expression)) {
    return;
  }

  seen.add(expression);

  if (ast.isObjectLiteralExpression(expression)) {
    return { config: expression };
  }

  if (ast.isCallExpression(expression)) {
    if (regions.has(expression)) {
      const config = literalConfig(expression.arguments.at(-1));

      return config && { config, file: expression.getSourceFile().fileName };
    }

    const returned = returnedExpression(
      binder(project, tokenOf(expression.expression))
    );

    const call = returned && unwrapConfig(returned);

    return call && ast.isCallExpression(call) && regions.has(call)
      ? resolveState(project, call, regions, seen)
      : undefined;
  }

  return ast.isIdentifier(expression) ||
    ast.isPropertyAccessExpression(expression) ||
    ast.isElementAccessExpression(expression)
    ? resolveState(
        project,
        expressionOf(binder(project, tokenOf(expression))),
        regions,
        seen
      )
    : undefined;
};

const checkStateFields = (
  config: ObjectLiteralExpression,
  add: (node: Node, message: string) => void
) => {
  const seen = new Set<string>();

  for (const property of config.properties) {
    const name = propertyName(property);

    if (name === undefined) {
      add(
        property,
        "list state fields explicitly; spreads or dynamic keys can hide regions"
      );
    } else if (seen.has(name)) {
      add(property, `duplicate state field ${name} can hide regions`);
    } else {
      seen.add(name);
    }
  }
};

const isParallel = (project: Project, config: ObjectLiteralExpression) => {
  const property = propertyValue(config, "type");

  if (!property) {
    return false;
  }

  const value = propertyExpression(project, property);
  const type = value && unwrapConfig(value);

  return type &&
    (ast.isStringLiteral(type) || ast.isNoSubstitutionTemplateLiteral(type))
    ? type.text === "parallel"
    : undefined;
};

const checkRegionFile = (
  parent: ObjectLiteralExpression,
  property: Node,
  name: string,
  file: string | undefined,
  used: Set<string>,
  add: (node: Node, message: string) => void
) => {
  const container = parent.getSourceFile().fileName;

  if (
    !file ||
    file === container ||
    path.dirname(file) !== path.dirname(container)
  ) {
    add(
      property,
      `${name} must use createStateConfig from its own sibling module`
    );
  } else if (used.has(file)) {
    add(property, `${name} shares region module ${path.basename(file)}`);
  } else {
    used.add(file);
  }
};

const checkRegions = (
  project: Project,
  machine: CallExpression,
  regions: ReadonlySet<CallExpression>,
  add: (node: Node, message: string) => void
) => {
  const root = literalConfig(machine.arguments[0]);

  if (!root) {
    add(machine, "machine root must be a createMachine object literal");

    return;
  }

  const used = new Set<string>();
  const seen = new Set<ObjectLiteralExpression>();

  const visit = (config: ObjectLiteralExpression) => {
    if (seen.has(config)) {
      return;
    }

    seen.add(config);
    checkStateFields(config, add);

    const parallel = isParallel(project, config);

    if (parallel === undefined) {
      add(
        propertyValue(config, "type") ?? config,
        "list the state type as a literal so parallel regions are visible"
      );
    }

    const states = propertyValue(config, "states");

    if (!states) {
      return;
    }

    const table = literalConfig(propertyExpression(project, states));

    if (!table || table.getSourceFile() !== config.getSourceFile()) {
      add(states, "list each child explicitly in the states table");

      return;
    }

    checkStateFields(table, add);

    for (const property of table.properties) {
      const name = propertyName(property);

      if (name === undefined) {
        continue;
      }

      const resolved = resolveState(
        project,
        propertyExpression(project, property),
        regions
      );

      const child =
        resolved &&
        (resolved.file ||
          resolved.config.getSourceFile() === table.getSourceFile())
          ? resolved
          : undefined;

      // A root parallel shell can stay inline; its children are the regions.
      if (
        parallel ||
        (config === root &&
          child &&
          propertyValue(child.config, "states") &&
          isParallel(project, child.config) === false)
      ) {
        checkRegionFile(config, property, name, child?.file, used, add);
      } else if (!child) {
        add(property, `${name} must have an inspectable state config`);
      }

      if (child) {
        visit(child.config);
      }
    }
  };

  visit(root);
};

const setupOutside = (
  project: Project,
  value: Expression,
  file: string,
  seen = new Set<Node>()
): boolean => {
  const expression = unwrap(value);

  if (seen.has(expression)) {
    return false;
  }

  seen.add(expression);

  if (expression.getSourceFile().fileName !== file) {
    return true;
  }

  if (ast.isCallExpression(expression)) {
    const callee = unwrap(expression.expression);

    const symbol = unalias(
      project,
      project.checker.getSymbolAtLocation(tokenOf(callee))
    );

    return (
      !!symbol &&
      isSetupExtension(symbol) &&
      (ast.isPropertyAccessExpression(callee) ||
        ast.isElementAccessExpression(callee)) &&
      setupOutside(project, callee.expression, file, seen)
    );
  }

  const next = expressionOf(binder(project, tokenOf(expression)));

  return !!next && setupOutside(project, next, file, seen);
};

const checkRoot = (
  project: Project,
  source: SourceFile,
  { machines, setups }: ReturnType<typeof inspect>,
  add: (node: Node, message: string) => void
) => {
  const file = source.fileName;

  const rootFile =
    path.basename(file) === "machine.ts" &&
    path.basename(path.dirname(file)) === "machine";

  for (const [index, machine] of machines.entries()) {
    if (!rootFile) {
      add(machine, "machine root belongs in machine/machine.ts");
    } else if (index > 0) {
      add(machine, "a machine module may have only one root");
    }

    const callee = unwrap(machine.expression);

    if (
      (ast.isPropertyAccessExpression(callee) ||
        ast.isElementAccessExpression(callee)) &&
      setupOutside(project, callee.expression, file)
    ) {
      add(machine, "machine setup belongs beside its root in machine.ts");
    }
  }

  if (rootFile) {
    const allowed = [...machines, ...setups];

    for (const statement of source.statements) {
      if (ast.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          const value =
            declaration.initializer && unwrap(declaration.initializer);

          if (
            !value ||
            !allowed.some(
              (call) => call.pos === value.pos && call.end === value.end
            )
          ) {
            add(
              declaration,
              "move non-setup/root declarations out of machine.ts"
            );
          }
        }
      } else if (
        ast.isFunctionDeclaration(statement) ||
        ast.isClassDeclaration(statement) ||
        ast.isExpressionStatement(statement)
      ) {
        add(statement, "move runtime implementation out of machine.ts");
      }
    }
  }
};

const serviceType = (checker: Checker, call: CallExpression) => {
  const signature = checker.getResolvedSignature(call)?.declaration;

  if (!signature || !context.test(signature.path)) {
    return;
  }

  const declaration = signature.resolve();

  // The zero-parameter overload only returns the factory, not a service key.
  if (
    !declaration ||
    !(
      ast.isCallSignatureDeclaration(declaration) ||
      ast.isFunctionTypeNode(declaration)
    ) ||
    declaration.parameters.length === 0
  ) {
    return;
  }

  let owner = declaration.parent;

  while (
    ast.isCallSignatureDeclaration(owner) ||
    ast.isTypeLiteralNode(owner)
  ) {
    owner = owner.parent;
  }

  if (
    !ast.isVariableDeclaration(owner) ||
    staticName(owner.name) !== "Service"
  ) {
    return;
  }

  const key = checker.getTypeAtLocation(call);
  const service = key && checker.getPropertyOfType(key, "Service");

  return { capabilities: service && checker.getTypeOfSymbol(service) };
};

const isEffectOperation = (symbol: TsSymbol | undefined) =>
  symbol &&
  (symbol.name === "Effect" || symbol.name === "Stream") &&
  originMatches(symbol, effect);

const hiddenMember = (member: TsSymbol) =>
  member.declarations.some((handle) => {
    const node = handle.resolve();

    return (
      node &&
      (ast.isPropertyDeclaration(node) ||
        ast.isMethodDeclaration(node) ||
        ast.isGetAccessorDeclaration(node) ||
        ast.isSetAccessorDeclaration(node) ||
        ast.isParameterDeclaration(node)) &&
      (ast.isPrivateIdentifier(node.name) ||
        node.modifiers?.some(
          (modifier) =>
            modifier.kind === SyntaxKind.PrivateKeyword ||
            modifier.kind === SyntaxKind.ProtectedKeyword
        ))
    );
  });

const operations = (
  checker: Checker,
  type: Type,
  prefix: string,
  seen: ReadonlySet<number> = new Set()
): string[] => {
  const value = checker.getNonNullableType(type) ?? type;
  const nominal = value.getSymbol();

  // OpenCode's unmodified generic Host service is a foreign interface, not a Directorate API.
  if (
    seen.has(value.id) ||
    (nominal?.name === "Context" && originMatches(nominal, host))
  ) {
    return [];
  }

  if (
    checker.getSignaturesOfType(value, SignatureKind.Call).length > 0 ||
    isEffectOperation(nominal)
  ) {
    return [prefix || "(call)"];
  }

  if (
    (prefix !== "" &&
      nominal?.declarations.some(
        ({ kind }) =>
          kind === SyntaxKind.ClassDeclaration ||
          kind === SyntaxKind.ClassExpression
      )) ||
    (!value.isObjectType() &&
      !value.isIntersectionType() &&
      !value.isUnionType())
  ) {
    return [];
  }

  const next = new Set([...seen, value.id]);

  if (value.isUnionType()) {
    return (value.getTypes() ?? []).flatMap((variant) =>
      operations(checker, variant, prefix, next)
    );
  }

  return checker.getPropertiesOfType(value).flatMap((member) => {
    if (
      (member.declarations.length > 0 &&
        member.declarations.every(({ path: source }) =>
          source.includes("/node_modules/")
        )) ||
      hiddenMember(member)
    ) {
      return [];
    }

    const memberType = checker.getTypeOfSymbol(member);
    const name = prefix === "" ? member.name : `${prefix}.${member.name}`;

    return memberType ? operations(checker, memberType, name, next) : [];
  });
};

const checkServices = (
  project: Project,
  node: Node,
  add: (node: Node, message: string) => void
) => {
  if (!ast.isCallExpression(node)) {
    return;
  }

  const service = serviceType(project.checker, node);

  if (!service) {
    return;
  }

  const { capabilities } = service;

  if (!capabilities || capabilities.isErrorType()) {
    add(node, "Context.Service operations could not be resolved");

    return;
  }

  const members = [
    ...new Set(operations(project.checker, capabilities, "")),
  ].toSorted();

  if (members.length > 12) {
    add(node, `${members.length} operations (limit 12): ${members.join(", ")}`);
  }
};

const splitLines = /\r\n|[\n\r\u2028\u2029]/u;

const nonBlankLines = (
  source: SourceFile,
  node: Node,
  declarative: readonly Expression[]
) => {
  const start = node.getStart();
  const first = source.getLineAndCharacterOfPosition(start).line;
  const exempt = new Set<number>();

  // Exempt the configuration text from a wrapper's count, not callbacks inside it.
  for (const config of declarative) {
    if (config.getStart() >= start && config.end <= node.end) {
      const from = source.getLineAndCharacterOfPosition(config.getStart()).line;
      const to = source.getLineAndCharacterOfPosition(config.end - 1).line;

      for (let line = from + 1; line < to; line += 1) {
        exempt.add(line);
      }
    }
  }

  return source.text
    .slice(start, node.end)
    .split(splitLines)
    .filter((text, index) => text.trim() !== "" && !exempt.has(first + index))
    .length;
};

export const observeSize = (
  project: Project,
  packageRoot: string,
  files: readonly string[]
) => {
  const sources = files.map((file) => {
    const source = project.program.getSourceFile(
      path.resolve(packageRoot, file)
    );

    if (!source) {
      throw new Error(`${file}: missing from the TypeScript project`);
    }

    return { calls: inspect(project, source), file, source };
  });

  const regions = new Set(sources.flatMap(({ calls }) => calls.regions));

  const structural = new Map<
    string,
    Map<string, { node: Node; message: string }>
  >();

  const addMachine = (node: Node, message: string) => {
    const file = node.getSourceFile().fileName;
    const findings = structural.get(file) ?? new Map();

    findings.set(`${node.pos}:${node.end}:${message}`, { message, node });
    structural.set(file, findings);
  };

  for (const { calls, source } of sources) {
    checkRoot(project, source, calls, addMachine);

    for (const machine of calls.machines) {
      checkRegions(project, machine, regions, addMachine);
    }
  }

  return sources.flatMap(({ calls, file, source }) => {
    const findings: {
      file: string;
      gate: SizeGate;
      line: number;
      column: number;
      message: string;
    }[] = [];

    const add = (gate: SizeGate, node: Node, message: string) => {
      findings.push({ ...sourcePoint(source, node), file, gate, message });
    };

    const lines = source.text
      .replace(/(?:\r\n|[\n\r\u2028\u2029])$/u, "")
      .split(splitLines).length;

    if (lines > 400) {
      findings.push({
        column: 1,
        file,
        gate: "L1",
        line: 401,
        message: `${lines} lines (limit 400)`,
      });
    }

    const declarative = [
      ...calls.machines.map((call) => literalConfig(call.arguments[0])),
      ...calls.regions.map((call) => literalConfig(call.arguments.at(-1))),
    ].filter((config) => config !== undefined);

    for (const { node, message } of structural.get(source.fileName)?.values() ??
      []) {
      add("L3", node, message);
    }

    // CI checks oxfmt before the size gate, so these are the formatted source lines.
    walk(source, (node) => {
      if (isFunction(node) && node.body) {
        const count = nonBlankLines(source, node, declarative);

        if (count > 60) {
          add("L2", node, `${count} nonblank function lines (limit 60)`);
        }
      }

      checkServices(project, node, (site, message) => add("L4", site, message));
    });

    return findings;
  });
};
