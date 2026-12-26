import assert from "node:assert/strict";
import path from "node:path";

import type { CallExpression, Expression, Node, SourceFile } from "tsrs/ast";
import {
  isArrowFunction,
  isBlock,
  isCallExpression,
  isConstKeyword,
  isElementAccessExpression,
  isFunctionDeclaration,
  isFunctionExpression,
  isFunctionTypeNode,
  isIdentifier,
  isImportSpecifier,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isPropertySignatureDeclaration,
  isStringLiteralLikeNode,
  isTemplateExpression,
  isVariableDeclaration,
  isVariableDeclarationList,
} from "tsrs/ast/is";
import { SignatureKind, SymbolFlags } from "tsrs/async";
import type { Project, Signature, Symbol as CompilerSymbol } from "tsrs/async";

import { withTypeScriptProject } from "../typescript-project.ts";
import { locationOf } from "./project-sources.ts";

const packageRoot = path.resolve(import.meta.dirname, "../..");
const src = path.join(packageRoot, "src");

const importsFrom = ({ imports }: SourceFile) =>
  imports.filter(isStringLiteralLikeNode);

/** Resolve the public API probes in the same compiler project as the calls. */
const resolveBoundarySymbols = async (
  { checker, program }: Project,
  files: readonly SourceFile[]
) => {
  const imports = files.flatMap(importsFrom);

  const findImport = (name: string) =>
    imports.find(({ text }) => text === name);

  const effectImport = () =>
    findImport("effect") ?? findImport("effect/Schema");

  const pluginImport = () => findImport("@opencode/plugin/effect");

  const missing = () =>
    effectImport() === undefined || pluginImport() === undefined;

  const addImports = async (file: string) => {
    const source = await program.getSourceFile(file);

    if (source !== undefined) {
      imports.push(...importsFrom(source));
    }
  };

  if (missing()) {
    const scanned = new Set<string>(files.map(({ fileName }) => fileName));
    // The entry point normally supplies both probes. Isolated projects may not
    // contain it, in which case search their actual source files.
    const entry = path.join(src, "index.ts");

    if (!scanned.has(entry)) {
      await addImports(entry);
      scanned.add(entry);
    }

    if (missing()) {
      const fileNames = await program.getSourceFileNames();

      const remaining = fileNames.filter((name) => {
        const relative = path.relative(src, name);

        return (
          !scanned.has(name) &&
          relative !== ".." &&
          !relative.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relative)
        );
      });

      const findRemainingImports = async (index: number): Promise<void> => {
        const name = remaining[index];

        if (!missing() || name === undefined) {
          return;
        }

        await addImports(name);
        await findRemainingImports(index + 1);
      };

      await findRemainingImports(0);
    }
  }

  const importedModule = async (
    statement: ReturnType<typeof findImport>,
    name: string
  ) => {
    assert.ok(statement, `No import for boundary probe ${name}`);

    const symbol = await checker.getSymbolAtLocation(statement);
    assert.ok(symbol, `TypeScript did not resolve ${name}`);

    return symbol;
  };

  const exported = async (module: CompilerSymbol, name: string) => {
    const symbol = await checker.getMemberInModuleExports(module, name);
    assert.ok(symbol, `TypeScript did not resolve export ${name}`);

    const target =
      symbol.flags === SymbolFlags.Alias
        ? await checker.getAliasedSymbol(symbol)
        : symbol;

    assert.equal(
      await checker.isUnknownSymbol(target),
      false,
      `TypeScript did not resolve target of ${name}`
    );

    return target;
  };

  const schemaImport = effectImport();
  const hostImport = pluginImport();

  const [codec, context] = await Promise.all([
    importedModule(schemaImport, "effect/Schema")
      .then(async (module) =>
        schemaImport === findImport("effect")
          ? await exported(module, "Schema")
          : module
      )
      .then(async (schema) => await exported(schema, "fromJsonString")),
    importedModule(hostImport, "@opencode/plugin/effect")
      .then(async (module) => await exported(module, "Plugin"))
      .then(async (plugin) => await exported(plugin, "Context")),
  ]);

  const storage = await checker.getPropertyOfType(
    await checker.getDeclaredTypeOfSymbol(context),
    "storage"
  );

  assert.ok(storage, "TypeScript did not resolve Plugin.Context.storage");

  const set = await checker.getPropertyOfType(
    await checker.getTypeOfSymbol(storage),
    "set"
  );

  assert.ok(set, "TypeScript did not resolve Plugin.Context.storage.set");

  return [
    { kind: "json", symbol: codec },
    { kind: "storage", symbol: set },
  ] as const;
};

const probesByProject = new WeakMap<
  Project,
  ReturnType<typeof resolveBoundarySymbols>
>();

const boundarySymbols = async (
  project: Project,
  files: readonly SourceFile[]
) => {
  const cached = probesByProject.get(project);

  if (cached !== undefined) {
    return await cached;
  }

  const pending = resolveBoundarySymbols(project, files);

  probesByProject.set(project, pending);

  try {
    return await pending;
  } catch (error) {
    probesByProject.delete(project);
    throw error;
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
    const parts = await checker.getTypeAtLocation(
      key.templateSpans.map(({ expression }) => expression)
    );

    const spans = key.templateSpans.map(({ literal }, index) => {
      const part = parts[index];

      return `${part?.isStringLiteralType() === true ? part.value : "*"}${literal.text}`;
    });

    return key.head.text + spans.join("");
  }

  const literal = await checker.getTypeAtLocation(key);

  return literal?.isStringLiteralType() ? literal.value : undefined;
};

/** Storage keys can be literals/templates, inline or returned by a single-expression key helper. */
const storageFamily = async (
  project: Project,
  call: CallExpression
): Promise<string | undefined> => {
  const [key] = call.arguments;

  if (key === undefined) {
    return undefined;
  }

  const resolvedSig = isCallExpression(key)
    ? await project.checker.getResolvedSignature(key)
    : undefined;

  const factory = resolvedSig?.declaration
    ? await resolvedSig.declaration.resolve(project)
    : undefined;

  return await storageKey(
    project,
    factory && isArrowFunction(factory) && !isBlock(factory.body)
      ? factory.body
      : key
  );
};

// Persisted codecs, external input readers, and output-only presentation codecs.
const classified = [
  "json:LedgerJson",
  "json:SettingsJson",
  "json:decodePr",
  "json:encodeExportPage",
  "json:encodeReturnedContent",
  "json:SettingsSummaryJson",
  "json:encodeProfileChoices",
  "json:encodeFilterPaths",
  "json:encodeDocumentValue",
  "json:encodeMigratedSettings",
  "json:encodeLegacyMode",
  "json:quotePath",
  "json:encodeHostLocation",
  "json:encodeMigratedSeal",
  "json:ExportManifest",
  "json:transcriptId",
  "json:StoredLease",
  "json:PendingCommit",
  "json:SealJson",
  // V2 migrators: the shared legacy JSON-object reader, and the Records layout stamp.
  "json:parseJsonObject",
  "json:StampJson",
] as const;

// Resolve aliases by type, including a function held under a different property name.
const possibleCallee = (expression: Expression): boolean =>
  isIdentifier(expression) ||
  isElementAccessExpression(expression) ||
  isPropertyAccessExpression(expression) ||
  (isParenthesizedExpression(expression) &&
    possibleCallee(expression.expression));

const visitCalls = (
  node: Node,
  calls: CallExpression[],
  otherUses: Set<string>
): void => {
  if (isCallExpression(node) && possibleCallee(node.expression)) {
    calls.push(node);
  }

  if (isIdentifier(node)) {
    const { parent } = node;
    const directCall = isCallExpression(parent) && parent.expression === node;

    const declarationName =
      (isVariableDeclaration(parent) ||
        isFunctionDeclaration(parent) ||
        isFunctionExpression(parent) ||
        isImportSpecifier(parent)) &&
      parent.name === node;

    if (!directCall && !declarationName) {
      otherUses.add(node.text);
    }
  }

  node.forEachChild((child) => {
    visitCalls(child, calls, otherUses);
  });
};

const hasOwnSignature = async (
  project: Project,
  symbol: CompilerSymbol,
  probeFiles: ReadonlySet<string>
) => {
  const target =
    symbol.flags === SymbolFlags.Alias
      ? await project.checker.getAliasedSymbol(symbol)
      : symbol;

  const [declaration] = target.declarations;

  if (declaration === undefined || probeFiles.has(declaration.path)) {
    return false;
  }

  // Function symbols have their own declarations even when overloaded.
  if (target.flags === SymbolFlags.Function) {
    return target.declarations.every(({ path: file }) => !probeFiles.has(file));
  }

  if (
    target.flags !== SymbolFlags.BlockScopedVariable ||
    target.declarations.length !== 1
  ) {
    return false;
  }

  const node = await declaration.resolve(project);

  if (
    node === undefined ||
    !isVariableDeclaration(node) ||
    !isVariableDeclarationList(node.parent)
  ) {
    return false;
  }

  const ownSignature = node.type
    ? isFunctionTypeNode(node.type)
    : node.initializer !== undefined &&
      (isArrowFunction(node.initializer) ||
        isFunctionExpression(node.initializer));

  const keyword = ownSignature ? node.parent.getFirstToken() : undefined;

  return keyword !== undefined && isConstKeyword(keyword);
};

const candidateCalls = async (
  project: Project,
  files: readonly SourceFile[],
  probeFiles: ReadonlySet<string>
) => {
  const calls: CallExpression[] = [];
  const bareCalls: CallExpression[] = [];

  for (const file of files) {
    const otherUses = new Set<string>();
    const fileCalls: CallExpression[] = [];
    visitCalls(file, fileCalls, otherUses);
    calls.push(...fileCalls);

    for (const call of fileCalls) {
      const { expression } = call;

      // If the binding also occurs outside a direct call, control flow can
      // narrow its type. Keep those calls, and any indirect callee, for the
      // checker. Spelling alone never identifies a boundary.
      if (isIdentifier(expression) && !otherUses.has(expression.text)) {
        bareCalls.push(call);
      }
    }
  }

  const symbols = await project.checker.getSymbolAtLocation(
    bareCalls.map(({ expression }) => expression)
  );

  const ownSignatures = new Map<number, ReturnType<typeof hasOwnSignature>>();

  const ownCalls = await Promise.all(
    bareCalls.map(async (call, index): Promise<CallExpression | undefined> => {
      const symbol = symbols[index];

      if (symbol === undefined) {
        return undefined;
      }

      let ownSignature = ownSignatures.get(symbol.id);

      if (ownSignature === undefined) {
        ownSignature = hasOwnSignature(project, symbol, probeFiles);
        ownSignatures.set(symbol.id, ownSignature);
      }

      return (await ownSignature) ? call : undefined;
    })
  );

  const omitted = new Set(ownCalls);

  return calls.filter((call) => !omitted.has(call));
};

export const codecBoundaries = async (
  project: Project,
  onlyFiles?: ReadonlySet<string>
) => {
  const { checker, program } = project;

  const expectedFiles =
    onlyFiles === undefined
      ? [
          ...new Bun.Glob("**/*.{ts,mts,cts,tsx}").scanSync({ cwd: src }),
        ].toSorted()
      : [...onlyFiles];

  const files = await Promise.all(
    expectedFiles.map(async (file) => {
      const source = await program.getSourceFile(path.join(src, file));
      assert.ok(source, `Stored boundary inventory must parse ${file}`);

      return source;
    })
  );

  const probes = await boundarySymbols(project, files);

  const declarationFiles = new Set(
    probes.flatMap(({ symbol }) =>
      symbol.declarations.map(({ path: file }) => file)
    )
  );

  const resolveKind = async (
    declaration: NonNullable<Signature["declaration"]>
  ) => {
    const node = await declaration.resolve(project);
    const parent = node?.parent;

    const name =
      (node && isFunctionDeclaration(node) ? node.name : undefined) ??
      (parent && isPropertySignatureDeclaration(parent)
        ? parent.name
        : undefined);

    const symbol = name && (await checker.getSymbolAtLocation(name));

    return probes.find((probe) => probe.symbol.id === symbol?.id)?.kind;
  };

  const declarationKinds = new Map<string, ReturnType<typeof resolveKind>>();

  const boundaryKind = (
    signature: Signature | undefined
  ): Promise<"json" | "storage" | undefined> | undefined => {
    const declaration = signature?.declaration;

    if (declaration === undefined || !declarationFiles.has(declaration.path)) {
      return undefined;
    }

    const key = `${declaration.path}:${declaration.index}`;
    let kind = declarationKinds.get(key);

    if (kind === undefined) {
      kind = resolveKind(declaration);
      declarationKinds.set(key, kind);
    }

    return kind;
  };

  const calls = await candidateCalls(project, files, declarationFiles);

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
        sigs.map(async (sig) => await boundaryKind(sig))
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
      const kind = await boundaryKind(await checker.getResolvedSignature(call));

      if (kind === undefined) {
        return [];
      }

      const { column, file, line } = locationOf(src, call);

      const identity =
        kind === "json" ? bindingOf(call) : await storageFamily(project, call);

      assert.ok(
        identity !== undefined && identity !== "",
        `Unclassified ${kind} boundary at ${file}:${line}:${column}; give it an explicit identity`
      );

      return [`${kind}:${identity}`];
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

export const assertJsonCodecInventory = async () =>
  await withTypeScriptProject(packageRoot, async (project) => {
    const boundaries = await codecBoundaries(project);
    assertRegisteredCodecs(boundaries);

    return boundaries;
  });
