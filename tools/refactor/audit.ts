import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  globSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { format } from "oxfmt";
import { SyntaxKind } from "typescript/unstable/ast";
import type {
  Node,
  ObjectLiteralExpression,
  SourceFile,
} from "typescript/unstable/ast";
import * as ast from "typescript/unstable/ast/is";
import { createScanner } from "typescript/unstable/ast/scanner";
import { API, SymbolFlags } from "typescript/unstable/sync";
import type { Checker, Project } from "typescript/unstable/sync";

// A1 is stored only in `comments`; the ledger independently tracks dispositions.
// Ranges are one-based UTF-16 line/column pairs, with an exclusive end. Offsets are zero-based.
// Findings are source evidence, not ownership decisions, proof of liveness, or a resolved ask graph.
const packagePath = "packages/opencode-directorate";
const outputPath = "refactor/audit/mechanical.json";
const repo = fileURLToPath(new URL("../../", import.meta.url));

const limits = {
  functionNonBlankLines: 60,
  moduleLines: 400,
  serviceMembers: 12,
};

type FindingCode = `A${2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13}`;

interface Finding {
  at: string;
  evidence: string;
  details?: {
    callee?: string;
    fields?: ContextField[];
    group?: string;
    keyOrMemberType?: string;
    lines?: number;
    memberCount?: number;
    members?: string[];
    nonBlankLines?: number;
    overLimit?: boolean;
    predicateCount?: number;
    literals?: string;
    references?: { at: string; nestedFunction?: boolean; use: string }[];
    sealMethod?: string;
    siblings?: { at: string; state: string | undefined }[];
    states?: { at: string; name: string | undefined }[];
    syntax?: string;
    syntaxScope?: string | { at: string; name: string };
    unresolved?: true;
    valueType?: string;
  };
}

interface ContextField {
  at: string;
  name: string | undefined;
  readers: { at: string; evidence: string; state?: string }[];
  schema: string;
}

interface Comment {
  at: string;
  offsets: [number, number];
  kind: "line" | "block" | "jsdoc";
  body: string;
  banner?: true;
}

interface Token {
  start: number;
  end: number;
  kind: SyntaxKind;
  text: string;
}

const ancestor = <T extends Node>(
  node: Node,
  match: (parent: Node) => parent is T
): T | undefined => {
  for (let { parent } = node; parent; { parent } = parent) {
    if (match(parent)) {
      return parent;
    }
  }

  return undefined;
};

const visit = (node: Node, read: (node: Node) => void): void => {
  read(node);
  node.forEachChild((child) => visit(child, read));
};

const staticName = (node: Node | undefined): string | undefined => {
  if (!node) {
    return undefined;
  }

  if (
    ast.isIdentifier(node) ||
    ast.isStringLiteral(node) ||
    ast.isNumericLiteral(node)
  ) {
    return node.text;
  }

  if (
    ast.isComputedPropertyName(node) &&
    ast.isStringLiteral(node.expression)
  ) {
    return node.expression.text;
  }

  return undefined;
};

const memberName = (node: Node): string | undefined => {
  if (ast.isPropertyAccessExpression(node)) {
    return node.name.text;
  }

  if (
    ast.isElementAccessExpression(node) &&
    ast.isStringLiteral(node.argumentExpression)
  ) {
    return node.argumentExpression.text;
  }

  return staticName(node);
};

const unwrap = (node: Node): Node => {
  if (
    ast.isParenthesizedExpression(node) ||
    ast.isAsExpression(node) ||
    ast.isSatisfiesExpression(node)
  ) {
    return unwrap(node.expression);
  }

  return node;
};

const objectLiteral = (
  node: Node | undefined
): ObjectLiteralExpression | undefined => {
  const unwrapped = node && unwrap(node);

  return unwrapped && ast.isObjectLiteralExpression(unwrapped)
    ? unwrapped
    : undefined;
};

const properties = (node: Node | undefined) =>
  objectLiteral(node)?.properties.filter(ast.isPropertyAssignment) ?? [];

const property = (node: Node | undefined, key: string) =>
  properties(node).find((entry) => staticName(entry.name) === key)?.initializer;

const range = (file: SourceFile, start: number, end: number): string => {
  const point = (offset: number) => {
    const { line, character } = file.getLineAndCharacterOfPosition(offset);

    return `${line + 1}:${character + 1}`;
  };

  return `${point(start)}-${point(end)}`;
};

const at = (node: Node) =>
  range(
    node.getSourceFile(),
    ast.isSourceFile(node) ? 0 : node.getStart(),
    node.end
  );

const brief = (node: Node) => {
  const text = node.getText().replaceAll(/\s+/gu, " ");

  return text.length > 140 ? `${text.slice(0, 137)}...` : text;
};

const address = (root: string, node: Node) =>
  `${path.relative(root, node.getSourceFile().fileName)}:${at(node)}`;

const blockKind = (text: string) =>
  text.startsWith("/**") ? "jsdoc" : "block";

const startsContinuation = (
  file: SourceFile,
  previous: Comment,
  start: number,
  column: number
) =>
  file.getLineAndCharacterOfPosition(previous.offsets[0]).character ===
    column &&
  /^(?:\r\n|[\r\n\u2028\u2029])[ \t]*$/u.test(
    file.text.slice(previous.offsets[1], start)
  );

const lexical = (file: SourceFile, nodes: readonly Node[]) => {
  // The scanner alone cannot distinguish division or a closing brace from regex/template continuation.
  const raw = new Map<number, Node>();

  for (const node of nodes) {
    switch (node.kind) {
      case SyntaxKind.RegularExpressionLiteral:
      case SyntaxKind.TemplateHead:
      case SyntaxKind.TemplateMiddle:
      case SyntaxKind.TemplateTail: {
        raw.set(node.getStart(), node);
        break;
      }

      default: {
        break;
      }
    }
  }

  const scanner = createScanner(false, file.languageVariant, file.text);
  const tokens: Token[] = [];
  const comments: Comment[] = [];
  let previousStandalone = false;

  while (true) {
    let kind = scanner.scan();

    if (kind === SyntaxKind.EndOfFile) {
      break;
    }

    const start = scanner.getTokenStart();
    const literal = raw.get(start);

    if (literal) {
      ({ kind } = literal);
      scanner.resetTokenState(literal.end);
    }

    const end = scanner.getTokenEnd();
    const text = file.text.slice(start, end);

    if (
      kind === SyntaxKind.SingleLineCommentTrivia ||
      kind === SyntaxKind.MultiLineCommentTrivia
    ) {
      const line = kind === SyntaxKind.SingleLineCommentTrivia;
      const column = file.getLineAndCharacterOfPosition(start).character;

      const standalone =
        line && file.text.slice(start - column, start).trim() === "";

      const previous = comments.at(-1);

      const continued =
        previous &&
        standalone &&
        previousStandalone &&
        startsContinuation(file, previous, start, column);

      if (continued) {
        previous.offsets[1] = end;
        previous.at = range(file, previous.offsets[0], end);
        previous.body = file.text.slice(...previous.offsets);
      } else {
        comments.push({
          at: range(file, start, end),
          body: text,
          kind: line ? "line" : blockKind(text),
          offsets: [start, end],
        });
      }

      previousStandalone = standalone;
    } else if (kind > SyntaxKind.LastTriviaToken) {
      tokens.push({ end, kind, start, text });
    }
  }

  for (const comment of comments) {
    if (/^\/\/\s*[-=━─*]{3,}\s*$/u.test(comment.body)) {
      comment.banner = true;
    }
  }

  return { comments, tokens };
};

const countCommentLines = (file: SourceFile, comments: readonly Comment[]) => {
  const lines = new Set<number>();

  for (const {
    offsets: [start, end],
  } of comments) {
    const first = file.getLineAndCharacterOfPosition(start).line;
    const last = file.getLineAndCharacterOfPosition(end - 1).line;

    for (let line = first; line <= last; line += 1) {
      lines.add(line);
    }
  }

  return lines.size;
};

// shortcut: token shape keeps identifier spelling and field order; only compare exact syntax until semantic equivalence is needed.
const fingerprint = (tokens: readonly Token[], node: Node) => {
  const start = node.getStart();
  let lo = 0;
  let hi = tokens.length;

  while (lo < hi) {
    const middle = Math.floor((lo + hi) / 2);

    if ((tokens[middle]?.start ?? Infinity) < start) {
      lo = middle + 1;
    } else {
      hi = middle;
    }
  }

  const parts: string[] = [];

  for (let index = lo; index < tokens.length; index += 1) {
    const token = tokens[index];

    if (!token || token.end > node.end) {
      break;
    }

    if (
      token.kind !== SyntaxKind.CommaToken ||
      !["}", "]", ")"].includes(tokens[index + 1]?.text ?? "")
    ) {
      parts.push(token.text);
    }
  }

  return JSON.stringify(parts);
};

const call = (node: Node, names: readonly string[]) =>
  ast.isCallExpression(node) &&
  names.includes(memberName(node.expression) ?? "")
    ? node
    : undefined;

const receiver = (node: Node): Node | undefined =>
  ast.isPropertyAccessExpression(node) || ast.isElementAccessExpression(node)
    ? node.expression
    : undefined;

const schemaMember = (node: Node): string | undefined =>
  ast.isPropertyAccessExpression(node) &&
  ast.isIdentifier(node.expression) &&
  node.expression.text === "Schema"
    ? node.name.text
    : undefined;

const functionNode = (node: Node) =>
  ast.isArrowFunction(node) ||
  ast.isFunctionExpression(node) ||
  ast.isFunctionDeclaration(node) ||
  ast.isMethodDeclaration(node) ||
  ast.isConstructorDeclaration(node) ||
  ast.isGetAccessorDeclaration(node) ||
  ast.isSetAccessorDeclaration(node);

const label = (node: Node): string => {
  for (
    let parent: Node | undefined = node;
    parent && !ast.isSourceFile(parent);
    { parent } = parent
  ) {
    if (
      ast.isVariableDeclaration(parent) ||
      ast.isFunctionExpression(parent) ||
      ast.isFunctionDeclaration(parent) ||
      ast.isMethodDeclaration(parent) ||
      ast.isPropertyAssignment(parent) ||
      ast.isClassDeclaration(parent)
    ) {
      const name = staticName(parent.name);

      if (name) {
        return name;
      }
    }
  }

  return "(anonymous)";
};

const declaration = (checker: Checker, node: Node) => {
  const symbol = checker.getSymbolAtLocation(node);

  const target =
    symbol?.flags === SymbolFlags.Alias
      ? checker.getAliasedSymbol(symbol)
      : symbol;

  return (target?.valueDeclaration ?? target?.declarations.at(0))?.resolve();
};

const contextFields = (checker: Checker, node: Node) => {
  const schema = unwrap(node);

  const named = ast.isIdentifier(schema)
    ? declaration(checker, schema)
    : undefined;

  const value =
    named && ast.isVariableDeclaration(named) && named.initializer
      ? unwrap(named.initializer)
      : schema;

  const struct = call(value, ["Struct"]);

  return struct && schemaMember(struct.expression) === "Struct"
    ? struct.arguments[0]
    : undefined;
};

const declaredNames = (file: SourceFile) =>
  file.statements.flatMap<Node & { readonly name?: Node | undefined }>(
    (node) => {
      if (ast.isVariableStatement(node)) {
        return [...node.declarationList.declarations];
      }

      return ast.isFunctionDeclaration(node) ||
        ast.isClassDeclaration(node) ||
        ast.isTypeAliasDeclaration(node) ||
        ast.isInterfaceDeclaration(node) ||
        ast.isEnumDeclaration(node)
        ? [node]
        : [];
    }
  );

const tableConstructor = (node: Node) => {
  if (!ast.isNewExpression(node)) {
    return;
  }

  const globalAccess = receiver(node.expression)?.getText() === "globalThis";

  const kind =
    ast.isIdentifier(node.expression) || globalAccess
      ? memberName(node.expression)
      : undefined;

  return kind === "Map" || kind === "Set" ? { kind, node } : undefined;
};

const sourceAudit = (root: string, file: SourceFile) => {
  const nodes: Node[] = [];
  visit(file, (node) => {
    nodes.push(node);
  });
  const { comments, tokens } = lexical(file, nodes);
  const findings: Partial<Record<FindingCode, Finding[]>> = {};

  const add = (
    code: FindingCode,
    node: Node,
    evidence: string,
    details?: Finding["details"]
  ) => {
    const entry = { at: at(node), evidence, ...(details && { details }) };
    (findings[code] ??= []).push(entry);
  };

  const lines = file.text.split(/\r\n|[\n\r\u2028\u2029]/u);

  if (lines.at(-1) === "") {
    lines.pop();
  }

  const metrics = {
    commentBlocks: comments.length,
    commentLines: countCommentLines(file, comments),
    largestFunctionNonBlankLines: 0,
    lines: lines.length,
    nonBlankLines: lines.filter((line) => line.trim() !== "").length,
  };

  return {
    add,
    file,
    lines,
    nodes,
    report: {
      comments,
      findings,
      metrics,
      path: path.relative(root, file.fileName),
      sha256: createHash("sha256").update(file.text).digest("hex"),
    },
    tokens,
  };
};

type SourceAudit = ReturnType<typeof sourceAudit>;

const machineLiterals = (nodes: readonly Node[]) =>
  nodes.flatMap((node) => {
    const machine = call(node, ["createMachine", "createStateConfig"]);
    const config = objectLiteral(machine?.arguments[0]);

    return machine && config ? [{ config, machine }] : [];
  });

const stateConfigs = (
  audit: SourceAudit,
  config: ObjectLiteralExpression,
  statePath: string,
  locations: Map<Node, string>
) => {
  locations.set(config, statePath);
  const states = properties(property(config, "states"));

  for (const key of ["always", "tags", "on"]) {
    const same = Map.groupBy(
      states.flatMap((state) => {
        const node = property(state.initializer, key);

        return node ? [{ node, state }] : [];
      }),
      ({ node }) => fingerprint(audit.tokens, node)
    );

    for (const siblings of same.values()) {
      const [first] = siblings;

      if (first && siblings.length > 1) {
        audit.add(
          "A10",
          first.node,
          `${statePath}: identical ${key}: ${brief(first.node)}`,
          {
            siblings: siblings.map(({ state, node }) => ({
              at: at(node),
              state: staticName(state.name),
            })),
          }
        );
      }
    }
  }

  for (const state of states) {
    const literal = objectLiteral(state.initializer);

    if (literal) {
      stateConfigs(
        audit,
        literal,
        `${statePath}.${staticName(state.name) ?? brief(state.name)}`,
        locations
      );
    }
  }
};

const setupFor = (checker: Checker, machine: Node) => {
  if (!ast.isCallExpression(machine)) {
    return;
  }

  const base = receiver(machine.expression);

  const decl =
    base && ast.isIdentifier(base) ? declaration(checker, base) : undefined;

  return decl && ast.isVariableDeclaration(decl) ? decl.initializer : base;
};

const discoverContexts = (
  root: string,
  checker: Checker,
  audits: readonly SourceAudit[]
) => {
  const fieldOwners = new Map<string, ContextField>();

  const contexts: {
    audit: SourceAudit;
    machine: string;
    node: Node;
    fields: ContextField[];
  }[] = [];

  const locations = new Map<Node, string>();

  for (const audit of audits) {
    for (const { machine, config } of machineLiterals(audit.nodes)) {
      const name = label(machine);
      stateConfigs(audit, config, name, locations);

      if (memberName(machine.expression) !== "createMachine") {
        continue;
      }

      const setup = setupFor(checker, machine);

      const source =
        (setup && call(setup, ["setup", "setupEffect"])?.arguments[0]) ??
        config;

      const context = property(property(source, "schemas"), "context");

      if (!context) {
        continue;
      }

      const definition = contextFields(checker, context);

      const fields = properties(definition).map((field) => {
        const key = address(root, field);

        const entry = fieldOwners.get(key) ?? {
          at: key,
          name: staticName(field.name),
          readers: [],
          schema: brief(field),
        };

        fieldOwners.set(key, entry);

        return entry;
      });

      contexts.push({ audit, fields, machine: name, node: context });
    }
  }

  return { contexts, fieldOwners, locations };
};

const readKey = (node: Node) => {
  if (ast.isPropertyAccessExpression(node)) {
    return node.name;
  }

  if (
    ast.isElementAccessExpression(node) &&
    ast.isStringLiteral(node.argumentExpression)
  ) {
    return node.argumentExpression;
  }

  if (
    ast.isBindingElement(node) &&
    ast.isObjectBindingPattern(node.parent) &&
    !node.dotDotDotToken
  ) {
    return node.propertyName ?? node.name;
  }
};

const structuralContext = (
  root: string,
  checker: Checker,
  audits: readonly SourceAudit[]
) => {
  const { contexts, fieldOwners, locations } = discoverContexts(
    root,
    checker,
    audits
  );

  const names = new Set([...fieldOwners.values()].map(({ name }) => name));

  for (const audit of audits) {
    const accesses = audit.nodes.flatMap((node) => {
      const key = readKey(node);
      const name = staticName(key);

      return key && name && names.has(name) ? [{ key, name, node }] : [];
    });

    const symbols = checker.getSymbolAtLocation(accesses.map(({ key }) => key));

    for (const [index, { name, node }] of accesses.entries()) {
      const fields = symbols[index]?.declarations;

      // A binding element's symbol may be the new local rather than the property.
      const type = ast.isBindingElement(node)
        ? checker.getTypeAtLocation(node.parent)
        : undefined;

      const declarations = type
        ? (checker.getPropertyOfType(type, name)?.declarations ?? fields)
        : fields;

      const matched = new Set<string>();

      for (const handle of declarations ?? []) {
        const target = handle.resolve();

        if (!target) {
          continue;
        }

        const targetAt = address(root, target);
        const entry = fieldOwners.get(targetAt);

        if (!entry || matched.has(targetAt)) {
          continue;
        }

        matched.add(targetAt);
        let state: string | undefined;

        for (let { parent } = node; parent && !state; { parent } = parent) {
          state = locations.get(parent);
        }

        entry.readers.push({
          at: address(root, node),
          evidence: brief(node),
          ...(state && { state }),
        });
      }
    }
  }

  for (const { audit, machine, node, fields } of contexts) {
    audit.add("A2", node, `${machine}: root schemas.context = ${brief(node)}`, {
      fields,
    });
  }
};

const grouped = (
  root: string,
  code: "A7" | "A8",
  entries: { key: string; node: Node; audit: SourceAudit }[]
) => {
  for (const group of Map.groupBy(entries, ({ key }) => key).values()) {
    const [first] = group;

    if (
      !first ||
      group.length < 2 ||
      (code === "A7" && new Set(group.map(({ audit }) => audit.file)).size < 2)
    ) {
      continue;
    }

    for (const { audit, node } of group) {
      audit.add(code, node, brief(node), { group: address(root, first.node) });
    }
  }
};

const serviceType = (node: Node) => {
  if (!ast.isClassDeclaration(node)) {
    return;
  }

  for (const clause of node.heritageClauses ?? []) {
    for (const base of clause.types) {
      let expr: Node = base.expression;

      while (ast.isCallExpression(expr)) {
        if (expr.expression.getText() === "Context.Service") {
          return expr.typeArguments?.[1];
        }

        expr = expr.expression;
      }
    }
  }
};

const isFactory = (node: Node) =>
  ast.isVariableDeclaration(node) &&
  /^make(?:[A-Z]|$)/u.test(staticName(node.name) ?? "");

const logic = (node: Node) =>
  call(node, ["createEffectLogic", "createEffectEventStreamLogic"]);

const targetIsLiteral = (node: Node, configs: ReadonlySet<Node>): boolean => {
  for (let { parent } = node; parent; { parent } = parent) {
    if (configs.has(parent)) {
      return true;
    }
  }

  return false;
};

const measure = (
  audit: SourceAudit,
  project: Project,
  node: Node,
  configs: ReadonlySet<Node>
) => {
  if (functionNode(node) && node.body) {
    const { line: start } = audit.file.getLineAndCharacterOfPosition(
      node.getStart()
    );

    const { line: end } = audit.file.getLineAndCharacterOfPosition(
      node.end - 1
    );

    const lines = audit.lines
      .slice(start, end + 1)
      .filter((line) => line.trim() !== "").length;

    const { metrics } = audit.report;
    metrics.largestFunctionNonBlankLines = Math.max(
      metrics.largestFunctionNonBlankLines,
      lines
    );

    if (lines > limits.functionNonBlankLines) {
      audit.add("A6", node, `L2: ${label(node)}`, { nonBlankLines: lines });
    }
  }

  if (ast.isClassDeclaration(node)) {
    const service = serviceType(node);

    if (service) {
      const { checker, program } = project;
      const type = checker.getTypeAtLocation(service);

      const members =
        type && !type.isErrorType()
          ? checker
              .getPropertiesOfType(type)
              .filter((symbol) =>
                symbol.declarations.some((handle) => {
                  const source = handle.resolve()?.getSourceFile();

                  return source && !program.isSourceFileDefaultLibrary(source);
                })
              )
              .map((symbol) => symbol.name)
              .toSorted()
          : undefined;

      audit.add(
        "A6",
        node,
        `L4: ${label(node)}`,
        members
          ? {
              memberCount: members.length,
              members,
              overLimit: members.length > limits.serviceMembers,
            }
          : { unresolved: true }
      );
    }
  }

  if (configs.has(node)) {
    const inlineStates = properties(property(node, "states")).filter((state) =>
      objectLiteral(state.initializer)
    );

    if (inlineStates.length > 0) {
      audit.add("A6", node, `L3: ${label(node)} inline state literals`, {
        states: inlineStates.map((state) => ({
          at: at(state),
          name: staticName(state.name),
        })),
      });
    }
  }
};

const branch = (node: Node) => {
  if (ast.isIfStatement(node) || ast.isSwitchStatement(node)) {
    return node.expression;
  }

  if (ast.isConditionalExpression(node)) {
    return node.condition;
  }

  if (
    ast.isBinaryExpression(node) &&
    (node.operatorToken.kind === SyntaxKind.AmpersandAmpersandToken ||
      node.operatorToken.kind === SyntaxKind.BarBarToken)
  ) {
    return node.left;
  }
};

const control = (node: Node): string | undefined => {
  if (ast.isIdentifier(node) && node.text === "globalThis") {
    return "globalThis reference";
  }

  if (
    (ast.isPrefixUnaryExpression(node) || ast.isPostfixUnaryExpression(node)) &&
    (node.operator === SyntaxKind.PlusPlusToken ||
      node.operator === SyntaxKind.MinusMinusToken)
  ) {
    return "increment/decrement";
  }

  if (
    ast.isBinaryExpression(node) &&
    (node.operatorToken.kind === SyntaxKind.PlusEqualsToken ||
      node.operatorToken.kind === SyntaxKind.MinusEqualsToken ||
      ((node.operatorToken.kind === SyntaxKind.PlusToken ||
        node.operatorToken.kind === SyntaxKind.MinusToken) &&
        ast.isNumericLiteral(node.right) &&
        node.right.text === "1"))
  ) {
    return "arithmetic update or ±1";
  }

  return undefined;
};

const tableTypes = (checker: Checker, node: Node) => {
  const typeArguments = ast.isNewExpression(node)
    ? node.typeArguments
    : undefined;

  if (typeArguments?.length) {
    return typeArguments.map(brief);
  }

  const type = checker.getTypeAtLocation(node);

  return type?.isTypeReference()
    ? checker
        .getTypeArguments(type)
        .map((argument) => checker.typeToString(argument, node))
    : [];
};

const tables = (checker: Checker, audit: SourceAudit) => {
  const instances = audit.nodes.flatMap((node) => {
    const table = tableConstructor(node);

    return table ? [table] : [];
  });

  const entries = instances.map(({ node, kind }) => {
    const owner = ancestor(node, functionNode);

    const binding =
      ast.isVariableDeclaration(node.parent) &&
      ast.isIdentifier(node.parent.name) &&
      node.parent.initializer === node
        ? node.parent.name
        : undefined;

    return { binding, kind, node, owner };
  });

  const names = new Set(
    entries.flatMap(({ binding }) => (binding ? [binding.text] : []))
  );

  const identifiers = audit.nodes
    .filter(ast.isIdentifier)
    .filter((node) => names.has(node.text));

  const symbols = checker.getSymbolAtLocation(identifiers);

  const ids = new Map(
    identifiers.map((node, index) => [node, symbols[index]?.id])
  );

  for (const { node, kind, owner, binding } of entries) {
    const id = binding && ids.get(binding);

    const references =
      id === undefined
        ? []
        : identifiers.flatMap((ref) => {
            if (ref === binding || ids.get(ref) !== id) {
              return [];
            }

            const site = receiver(ref.parent) === ref ? ref.parent : ref;

            const usage =
              ast.isCallExpression(site.parent) &&
              site.parent.expression === site
                ? site.parent
                : site;

            return [
              {
                at: at(usage),
                use: memberName(site) ?? ref.text,
                ...(ancestor(ref, functionNode) !== owner && {
                  nestedFunction: true,
                }),
              },
            ];
          });

    const types = tableTypes(checker, node);
    audit.add("A5", node, `${binding?.text ?? "(unbound)"} = ${brief(node)}`, {
      syntaxScope: owner ? { at: at(owner), name: label(owner) } : "module",
      ...(types[0] && { keyOrMemberType: types[0] }),
      ...(types[1] && { valueType: types[1] }),
      references,
    });

    if (kind === "Map" && types.some((type) => /\bDeferred\b/u.test(type))) {
      audit.add("A11", node, `Deferred map: ${binding?.text ?? brief(node)}`);
    }
  }
};

const capabilities = new Set([
  "ask",
  "tell",
  "post",
  "detach",
  "settled",
  "mutate",
  "shipStamp",
  "autoReport",
  "capture",
  "sealed",
  "clearMarker",
  "clearMarkerIf",
  "applySessionEvent",
  "join",
]);

const flowSite = (node: Node) => {
  let parent: Node | undefined = node;
  let wrapper: string | undefined;

  while (parent && !ast.isStatement(parent) && !functionNode(parent)) {
    if (ast.isAwaitExpression(parent) || ast.isYieldExpression(parent)) {
      const effect = SyntaxKind[parent.kind];

      return wrapper ? `${effect} via ${wrapper}` : effect;
    }

    if (parent !== node && ast.isCallExpression(parent)) {
      wrapper ??= `${brief(parent.expression)} argument/receiver`;
    }

    ({ parent } = parent);
  }

  return wrapper;
};

const primitives = (audit: SourceAudit, node: Node) => {
  if (
    ast.isParameterDeclaration(node) &&
    node.type &&
    (node.type.kind === SyntaxKind.StringKeyword ||
      node.type.kind === SyntaxKind.NumberKeyword)
  ) {
    audit.add("A4", node, brief(node));
  }

  const member = schemaMember(node);

  if (member === "Finite" || member === "String") {
    const field = ancestor(node, ast.isPropertyAssignment);

    if (field) {
      audit.add(
        "A4",
        node,
        `${staticName(field.name) ?? brief(field.name)}: ${brief(node)}`
      );
    }
  }

  if (
    ast.isVariableDeclaration(node) &&
    staticName(node.name)?.endsWith("_MS")
  ) {
    audit.add("A4", node, brief(node));
  }
};

const predicateKey = (audit: SourceAudit, node: Node) => {
  if (
    ast.isCallExpression(node) &&
    /^(?:is|makeFilter|Struct|Union|TaggedUnion|Literal|Literals|Record|Array|optional|UndefinedOr|NullOr)$/u.test(
      schemaMember(node.expression) ?? ""
    )
  ) {
    return fingerprint(audit.tokens, node);
  }

  if (
    functionNode(node) &&
    node.body &&
    /^(?:is|has|can|should)[A-Z]/u.test(label(node))
  ) {
    return `body:${fingerprint(audit.tokens, node.body)}`;
  }
};

const pickedSet = (checker: Checker, node: Node) => {
  if (!ast.isCallExpression(node) || schemaMember(node.expression) !== "is") {
    return;
  }

  const [argument] = node.arguments;
  const pick = argument && call(unwrap(argument), ["pick"]);
  const base = pick && receiver(pick.expression);

  const decl =
    base && ast.isIdentifier(base) ? declaration(checker, base) : undefined;

  const initializer =
    decl && ast.isVariableDeclaration(decl) && decl.initializer;

  const set = initializer && call(unwrap(initializer), ["Literals"]);

  return set && schemaMember(set.expression) === "Literals" ? set : undefined;
};

const capabilityAccess = (node: Node) => {
  if (ast.isCallExpression(node)) {
    return node.expression;
  }

  const { parent } = node;

  if (!parent) {
    return;
  }

  if (ast.isCallExpression(parent) && parent.expression === node) {
    return;
  }

  if (
    ast.isPropertyAccessExpression(node) ||
    ast.isElementAccessExpression(node)
  ) {
    return node;
  }

  if (
    ast.isIdentifier(node) &&
    (ast.isShorthandPropertyAssignment(parent) ||
      (ast.isCallExpression(parent) &&
        parent.arguments.some((argument) => argument === node)))
  ) {
    return node;
  }
};

const sealMethod = (checker: Checker, access: Node) => {
  const key = readKey(access);
  const name = staticName(key);

  const target =
    key && name && /^with[A-Z]/u.test(name)
      ? declaration(checker, key)
      : undefined;

  return target &&
    ast.isMethodDeclaration(target) &&
    ast.isClassDeclaration(target.parent) &&
    target.parent.name?.text === "Seal"
    ? target
    : undefined;
};

const resolvedLocalCallee = (root: string, checker: Checker, access: Node) => {
  const key = ast.isIdentifier(access) ? access : readKey(access);
  const target = key && declaration(checker, key);

  if (!target) {
    return;
  }

  const relative = path.relative(root, target.getSourceFile().fileName);

  if (
    !relative.startsWith("../") &&
    !relative.split("/").includes("node_modules")
  ) {
    return address(root, target);
  }
};

const capability = (
  root: string,
  checker: Checker,
  audit: SourceAudit,
  node: Node
) => {
  const access = capabilityAccess(node);
  const name = access && memberName(access);

  if (
    !access ||
    !name ||
    (name === "join" && receiver(access)?.getText() !== "Fiber")
  ) {
    return;
  }

  const seal = sealMethod(checker, access);

  if (capabilities.has(name) || seal) {
    const syntax = flowSite(node);

    const callee = seal
      ? undefined
      : resolvedLocalCallee(root, checker, access);

    audit.add(
      "A13",
      node,
      `${ast.isCallExpression(node) ? "call" : "reference"}: ${brief(access)}`,
      {
        ...(callee && { callee }),
        ...(seal && { sealMethod: address(root, seal) }),
        ...(syntax && { syntax }),
      }
    );
  }
};

const inspect = (root: string, project: Project, audit: SourceAudit) => {
  const { file, nodes, add } = audit;
  const { checker } = project;

  const configs = new Set<Node>(
    machineLiterals(nodes).map(({ config }) => config)
  );

  const predicates: { key: string; node: Node; audit: SourceAudit }[] = [];
  const picks: { set: Node; node: Node; audit: SourceAudit }[] = [];

  if (audit.lines.length > limits.moduleLines) {
    add("A6", file, "L1: module", { lines: audit.lines.length });
  }

  tables(checker, audit);

  for (const node of nodes) {
    measure(audit, project, node, configs);
    primitives(audit, node);
    capability(root, checker, audit, node);

    if (
      (ast.isPropertyAssignment(node) ||
        ast.isShorthandPropertyAssignment(node)) &&
      staticName(node.name) === "target" &&
      !targetIsLiteral(node, configs)
    ) {
      add("A3", node, brief(node));
    }

    const key = predicateKey(audit, node);
    const set = pickedSet(checker, node);
    const handRolled = control(node);

    if (key) {
      predicates.push({ audit, key, node });
    }

    if (set) {
      picks.push({ audit, node, set });
    }

    if (handRolled) {
      add("A11", node, `${handRolled}: ${brief(node)}`);
    }

    const test = branch(node);

    if (test) {
      const boundary = ancestor(node, (parent): parent is Node =>
        Boolean(logic(parent) || isFactory(parent))
      );

      if (boundary) {
        add("A12", test, `${label(boundary)}: ${brief(test)}`);
      }
    }
  }

  return { picks, predicates };
};

export const auditProject = (
  root: string,
  config: string,
  paths: readonly string[]
) => {
  const api = new API({ cwd: root });

  try {
    using snapshot = api.updateSnapshot({ openProjects: [config] });
    const project: Project | undefined = snapshot.getProject(config);

    if (!project) {
      throw new Error(`TypeScript project not found: ${config}`);
    }

    const { checker, program } = project;

    const audits = paths.toSorted().map((relativePath) => {
      const file = program.getSourceFile(path.resolve(root, relativePath));

      if (!file || program.getSyntacticDiagnostics(file.fileName).length > 0) {
        throw new Error(`Could not parse ${relativePath}`);
      }

      return sourceAudit(root, file);
    });

    structuralContext(root, checker, audits);
    const findings = audits.map((audit) => inspect(root, project, audit));
    grouped(
      root,
      "A7",
      audits.flatMap((audit) =>
        declaredNames(audit.file).flatMap((node) => {
          const key = node.name && staticName(node.name);

          if (key && node.name) {
            if (
              /^(?:adopt|attached|committed|decided|finished|settled|submitted|yielded)$/u.test(
                key
              )
            ) {
              audit.add("A7", node.name, `Unqualified name: ${key}`);
            }

            return [{ audit, key, node: node.name }];
          }

          return [];
        })
      )
    );
    grouped(
      root,
      "A8",
      findings.flatMap(({ predicates }) => predicates)
    );

    for (const picks of Map.groupBy(
      findings.flatMap((entry) => entry.picks),
      ({ set }) => address(root, set)
    ).values()) {
      if (picks.length >= 2) {
        for (const { audit, node, set } of picks) {
          audit.add("A9", node, brief(node), {
            literals: address(root, set),
            predicateCount: picks.length,
          });
        }
      }
    }

    return { files: audits.map(({ report }) => report), limits, version: 1 };
  } finally {
    api.close();
  }
};

export const auditJson = async (
  report: ReturnType<typeof auditProject>,
  baseline: string | null = null
): Promise<string> => {
  const { code, errors } = await format(
    outputPath,
    JSON.stringify({ baseline, ...report }),
    { printWidth: 80 }
  );

  if (errors.length > 0) {
    throw new Error(`Could not format ${outputPath}`);
  }

  return code;
};

const scan = (root: string) => {
  const paths = globSync(`${packagePath}/src/**/*.ts`, { cwd: root });

  if (paths.length === 0) {
    throw new Error(`No TypeScript files under ${packagePath}/src`);
  }

  return auditProject(
    root,
    path.resolve(root, `${packagePath}/tsconfig.json`),
    paths
  );
};

const scanBaseline = (root: string, baseline: string) => {
  // Physical snapshot keeps package configuration and all source imports on the same Git revision.
  const snapshot = realpathSync(
    mkdtempSync(path.join(tmpdir(), "directorate-audit-base-"))
  );

  try {
    const archive = execFileSync("git", ["archive", baseline], {
      cwd: root,
      maxBuffer: 32 * 1024 * 1024,
    });

    execFileSync("tar", ["-xf", "-", "-C", snapshot], { input: archive });

    // Keep the checkout's frozen install; never install into the disposable snapshot.
    for (const directory of ["node_modules", `${packagePath}/node_modules`]) {
      const installed = path.join(root, directory);

      if (existsSync(installed)) {
        symlinkSync(installed, path.join(snapshot, directory), "dir");
      }
    }

    return scan(snapshot);
  } finally {
    rmSync(snapshot, { force: true, recursive: true });
  }
};

export const runAudit = async (root: string, args: readonly string[]) => {
  const [mode] = args;

  if (args.length > 1 || (mode && mode !== "--check" && mode !== "--live")) {
    throw new Error("Usage: node tools/refactor/audit.ts [--check | --live]");
  }

  if (mode === "--live") {
    return auditJson(scan(root));
  }

  const baseline = execFileSync(
    "git",
    ["rev-parse", "--verify", "refs/tags/sem-base^{commit}"],
    {
      cwd: root,
      encoding: "utf-8",
    }
  ).trim();

  const report = scanBaseline(root, baseline);
  const actual = await auditJson(report, baseline);
  const destination = path.resolve(root, outputPath);

  if (mode === "--check") {
    if (readFileSync(destination, "utf-8") !== actual) {
      throw new Error(
        `${outputPath} is out of date; run node tools/refactor/audit.ts`
      );
    }
  } else {
    writeFileSync(destination, actual);
  }

  return `${mode === "--check" ? "Checked" : "Wrote"} ${outputPath} (${report.files.length} files at ${baseline})\n`;
};

if (import.meta.main) {
  process.stdout.write(await runAudit(repo, process.argv.slice(2)));
}
