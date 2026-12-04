import assert from "node:assert/strict";
import { globSync } from "node:fs";
import path from "node:path";

import type { CallExpression, Expression, Node } from "typescript/ast";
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
} from "typescript/ast/is";
import { SignatureKind } from "typescript/async";
import type { Project, Signature } from "typescript/async";

import { withTypeScriptProject } from "../typescript-project.ts";
import { locationOf, semanticFiles } from "./project-sources.ts";

const packageRoot = path.resolve(import.meta.dirname, "../..");
const src = path.join(packageRoot, "src");

const EFFECT_SCHEMA = /\/node_modules\/effect\/dist\/schema\.d\.ts$/iu;

const HOST_STORAGE =
  /\/node_modules\/@opencode\/plugin\/dist\/effect\/storage\.d\.ts$/iu;

const boundaryKind = async (
  project: Project,
  signature: Signature | undefined
) => {
  const entry = signature?.declaration;

  if (entry === undefined) {
    return;
  }

  if (EFFECT_SCHEMA.test(entry.path)) {
    const node = await entry.resolve(project);

    if (
      node &&
      isFunctionDeclaration(node) &&
      node.name?.text === "fromJsonString"
    ) {
      return "json";
    }
  }

  if (HOST_STORAGE.test(entry.path)) {
    const resolved = await entry.resolve(project);
    const member = resolved?.parent;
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

const storageKey = async ({ checker }: Project, key: Expression) => {
  if (isStringLiteralLikeNode(key)) {
    return key.text;
  }

  if (isTemplateExpression(key)) {
    const spans = await Promise.all(
      key.templateSpans.map(async ({ expression, literal }) => {
        const part = await checker.getTypeAtLocation(expression);

        return `${part?.isStringLiteralType() ? part.value : "*"}${literal.text}`;
      })
    );

    return key.head.text + spans.join("");
  }

  const literal = await checker.getTypeAtLocation(key);

  return literal?.isStringLiteralType() ? literal.value : undefined;
};

/** Ship's keys are literals/templates, inline or returned by a single-expression key helper. */
const storageFamily = async (project: Project, call: CallExpression) => {
  const [key] = call.arguments;

  if (key === undefined) {
    return;
  }

  const resolvedSig = isCallExpression(key)
    ? await project.checker.getResolvedSignature(key)
    : undefined;

  const factory = resolvedSig?.declaration
    ? await resolvedSig.declaration.resolve(project)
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

export const codecBoundaries = async (
  project: Project,
  onlyFiles?: ReadonlySet<string>
) => {
  const { checker } = project;
  const allFiles = await semanticFiles(project, src);

  const parsed = new Set(
    allFiles.map(({ source }) => path.relative(src, source.fileName))
  );

  const expectedFiles =
    onlyFiles === undefined
      ? globSync(["**/*.ts", "**/*.mts", "**/*.cts", "**/*.tsx"], {
          cwd: src,
        })
      : [...onlyFiles];

  const missing = expectedFiles.filter((file) => !parsed.has(file));

  assert.deepEqual(
    missing,
    [],
    "Stored boundary inventory must parse every TypeScript source file"
  );

  const files =
    onlyFiles === undefined
      ? allFiles
      : allFiles.filter(({ source }) =>
          onlyFiles.has(path.relative(src, source.fileName))
        );

  const calls = files.flatMap(({ nodes }) =>
    nodes
      .filter(isCallExpression)
      .filter(({ expression }) => possibleCallee(expression))
  );

  // Batch callee types, then ask for each distinct type's overloads at most once.
  const types = await checker.getTypeAtLocation(
    calls.map(({ expression }) => expression)
  );

  const distinctTypes = new Map<number, (typeof types)[number]>();

  for (const type of types) {
    if (type !== undefined && !distinctTypes.has(type.id)) {
      distinctTypes.set(type.id, type);
    }
  }

  const candidateEntries = await Promise.all(
    [...distinctTypes.entries()].map(async ([id, type]) => {
      const sigs = await checker.getSignaturesOfType(type, SignatureKind.Call);

      const kinds = await Promise.all(
        sigs.map((signature) => boundaryKind(project, signature))
      );

      return [id, kinds.some((kind) => kind !== undefined)] as const;
    })
  );

  const candidates = new Map<number, boolean>(candidateEntries);

  const matchedCalls = calls.filter((_, index) => {
    const type = types[index];

    return type !== undefined && candidates.get(type.id) === true;
  });

  const boundaries = await Promise.all(
    matchedCalls.map(async (call) => {
      const kind = await boundaryKind(
        project,
        await checker.getResolvedSignature(call)
      );

      if (kind === undefined) {
        return [];
      }

      const { column, file, line } = locationOf(src, call);

      const identity =
        kind === "json" ? bindingOf(call) : await storageFamily(project, call);

      assert.ok(
        identity,
        `Unclassified ${kind} boundary at ${file}:${line}:${column}; give it an explicit identity`
      );

      return [`${kind}:${file}#${identity}`];
    })
  );

  return boundaries.flat().toSorted();
};

export const assertRegisteredCodecs = (boundaries: readonly string[]) => {
  assert.deepEqual(
    boundaries,
    classified.toSorted(),
    "Stored boundary inventory changed"
  );
};

export const assertJsonCodecInventory = () =>
  withTypeScriptProject(packageRoot, async (project) => {
    const boundaries = await codecBoundaries(project);
    assertRegisteredCodecs(boundaries);

    return boundaries;
  });
