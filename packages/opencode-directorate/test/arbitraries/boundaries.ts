import assert from "node:assert/strict";
import { globSync } from "node:fs";
import path from "node:path";

import type { CallExpression, Expression, Node } from "typescript/unstable/ast";
import {
  isArrowFunction,
  isBlock,
  isCallExpression,
  isElementAccessExpression,
  isFunctionDeclaration,
  isIdentifier,
  isInterfaceDeclaration,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isPropertySignatureDeclaration,
  isStringLiteralLikeNode,
  isTemplateExpression,
  isVariableDeclaration,
} from "typescript/unstable/ast/is";
import { SignatureKind } from "typescript/unstable/sync";
import type { Project, Signature } from "typescript/unstable/sync";

import { withArchitectureProject } from "../architecture-graph.ts";
import { locationOf, semanticFiles } from "../architecture-semantic-project.ts";

const packageRoot = path.resolve(import.meta.dirname, "../..");
const src = path.join(packageRoot, "src");

const EFFECT_SCHEMA = /\/node_modules\/effect\/dist\/schema\.d\.ts$/iu;

const HOST_STORAGE =
  /\/node_modules\/@opencode\/plugin\/dist\/effect\/storage\.d\.ts$/iu;

const boundaryKind = (project: Project, signature: Signature | undefined) => {
  const entry = signature?.declaration;

  if (entry === undefined) {
    return;
  }

  if (EFFECT_SCHEMA.test(entry.path)) {
    const node = entry.resolve(project);

    if (
      node &&
      isFunctionDeclaration(node) &&
      node.name?.text === "fromJsonString"
    ) {
      return "json";
    }
  }

  if (HOST_STORAGE.test(entry.path)) {
    const member = entry.resolve(project)?.parent;
    const owner = member?.parent;

    if (
      member &&
      isPropertySignatureDeclaration(member) &&
      isIdentifier(member.name) &&
      member.name.text === "set" &&
      owner &&
      isInterfaceDeclaration(owner) &&
      owner.name.text === "StorageDomain"
    ) {
      return "storage";
    }
  }
};

const bindingOf = (node: Node): string | undefined => {
  const { parent } = node;

  if (parent === undefined) {
    return undefined;
  }

  if (isVariableDeclaration(parent) && isIdentifier(parent.name)) {
    return parent.name.text;
  }

  return bindingOf(parent);
};

const storageKey = ({ checker }: Project, key: Expression) => {
  if (isStringLiteralLikeNode(key)) {
    return key.text;
  }

  if (isTemplateExpression(key)) {
    return (
      key.head.text +
      key.templateSpans
        .map(({ expression, literal }) => {
          const part = checker.getTypeAtLocation(expression);

          return `${part?.isStringLiteralType() ? part.value : "*"}${literal.text}`;
        })
        .join("")
    );
  }

  const literal = checker.getTypeAtLocation(key);

  return literal?.isStringLiteralType() ? literal.value : undefined;
};

/** Ship's keys are literals/templates, inline or returned by a single-expression key helper. */
const storageFamily = (project: Project, call: CallExpression) => {
  const [key] = call.arguments;

  if (key === undefined) {
    return;
  }

  const factory = isCallExpression(key)
    ? project.checker.getResolvedSignature(key)?.declaration?.resolve(project)
    : undefined;

  return storageKey(
    project,
    factory && isArrowFunction(factory) && !isBlock(factory.body)
      ? factory.body
      : key
  );
};

// Public/private wire codec roles, both Ship storage key families, and the two external input readers.
const classified = [
  "json:feature/ledger/entry.ts#LedgerJson",
  "json:feature/settings/file.ts#SettingsJson",
  "json:platform/github.ts#decodePr",
  "json:records/export.ts#ExportManifest",
  "json:records/export-sessions.ts#transcriptId",
  "json:records/lease/file.ts#StoredLease",
  "json:records/journal.ts#PendingCommit",
  "json:seal/record.ts#SealJson",
  "json:workflow/review/binding/intent.ts#IntentJson",
  "json:workflow/ship/office/writers.ts#WriterHandoverText",
  "storage:workflow/ship/storage.ts#ship-attach:*",
  "storage:workflow/ship/storage.ts#ship:*",
] as const;

// The registered APIs are named calls; identifiers may conceal an import or local alias.
const possibleCallee = (expression: Expression): boolean =>
  isIdentifier(expression) ||
  isElementAccessExpression(expression) ||
  (isPropertyAccessExpression(expression) &&
    (expression.name.text === "fromJsonString" ||
      expression.name.text === "set")) ||
  (isParenthesizedExpression(expression) &&
    possibleCallee(expression.expression));

export const codecBoundaries = (project: Project) => {
  const { checker } = project;
  const files = semanticFiles(project, src);

  const parsed = new Set(
    files.map(({ source }) => path.relative(src, source.fileName))
  );

  const missing = globSync(["**/*.ts", "**/*.mts", "**/*.cts", "**/*.tsx"], {
    cwd: src,
  }).filter((file) => !parsed.has(file));

  assert.deepEqual(
    missing,
    [],
    "Stored boundary inventory must parse every TypeScript source file"
  );

  const calls = files.flatMap(({ nodes }) =>
    nodes
      .filter(isCallExpression)
      .filter(({ expression }) => possibleCallee(expression))
  );

  // Batch callee types, then ask for each distinct type's overloads at most once.
  const types = checker.getTypeAtLocation(
    calls.map(({ expression }) => expression)
  );

  const candidates = new Map<number, boolean>();

  return calls
    .flatMap((call, index) => {
      const type = types[index];

      if (type === undefined) {
        return [];
      }

      let candidate = candidates.get(type.id);

      if (candidate === undefined) {
        candidate = checker
          .getSignaturesOfType(type, SignatureKind.Call)
          .some((signature) => boundaryKind(project, signature) !== undefined);
        candidates.set(type.id, candidate);
      }

      const kind = candidate
        ? boundaryKind(project, checker.getResolvedSignature(call))
        : undefined;

      if (kind === undefined) {
        return [];
      }

      const { column, file, line } = locationOf(src, call);

      const identity =
        kind === "json" ? bindingOf(call) : storageFamily(project, call);

      assert.ok(
        identity,
        `Unclassified ${kind} boundary at ${file}:${line}:${column}; give it an explicit identity`
      );

      return [`${kind}:${file}#${identity}`];
    })
    .toSorted();
};

export const assertRegisteredCodecs = (boundaries: readonly string[]) => {
  assert.deepEqual(
    boundaries,
    classified.toSorted(),
    "Stored boundary inventory changed"
  );
};

export const assertJsonCodecInventory = () =>
  withArchitectureProject(packageRoot, (project) =>
    assertRegisteredCodecs(codecBoundaries(project))
  );
