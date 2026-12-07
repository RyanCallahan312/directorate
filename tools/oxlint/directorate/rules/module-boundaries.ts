import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { defineRule } from "@oxlint/plugins";
import { SyntaxKind } from "typescript/ast";
import type {
  ExportDeclaration,
  Expression,
  ImportDeclaration,
  Node as TsNode,
  PropertyName,
  SourceFile,
  VariableDeclaration,
} from "typescript/ast";
import * as ast from "typescript/ast/is";
import { API } from "typescript/sync";

import {
  isSourcePath,
  localPathOf,
  normalizeSeparators,
  packageRoot,
  sourcePathOf,
  srcRoot,
} from "./source-paths.ts";
import { moduleReferenceVisitors } from "./syntax.ts";
import type { ModuleReference } from "./syntax.ts";

const foundations = ["seal", "records", "platform"];

const entryDependencies = new Map<string, readonly string[]>([
  [
    "review",
    ["agents", "dispatch", "ledger", "report", "settings", ...foundations],
  ],
  ["agents", foundations],
  ["dispatch", foundations],
  ["ledger", foundations],
  ["report", foundations],
  ["settings", foundations],
  ["seal", ["records", "platform"]],
  ["records", ["platform"]],
  ["platform", []],
]);

const compositionRoots = new Set(["index.ts", "composition.ts"]);

const effectPackage = /^effect(?:\/|$)/u;
const rpcPackage = /^@opencode\/plugin\/rpc$/u;
const guiPackage = /^@opencode\/plugin\/gui$/u;
const tuiPackage = /^@opencode\/plugin\/tui$/u;

const primitivePackage = /^(?:effect(?:\/|$)|@opencode\/plugin\/rpc$)/u;

interface ClientAllowlist {
  readonly typeOnly: readonly RegExp[];
  readonly value: readonly RegExp[];
}

const clientAllowlists = new Map<string, ClientAllowlist>([
  [
    "gui.ts",
    {
      typeOnly: [effectPackage, rpcPackage, guiPackage],
      value: [effectPackage, rpcPackage, guiPackage],
    },
  ],
  [
    "tui.ts",
    {
      typeOnly: [effectPackage, rpcPackage, tuiPackage],
      value: [effectPackage, rpcPackage],
    },
  ],
  [
    "rpc.ts",
    {
      typeOnly: [effectPackage, rpcPackage],
      value: [effectPackage, rpcPackage],
    },
  ],
]);

const isClientPackageAllowed = (
  client: string,
  specifier: string,
  isTypeOnly: boolean
) => {
  const allowlist = clientAllowlists.get(client);

  if (!allowlist) {
    return false;
  }

  const patterns = isTypeOnly ? allowlist.typeOnly : allowlist.value;

  return patterns.some((pattern) => pattern.test(specifier));
};

const SERVICE_CONSTRUCTORS = new Set(["Reference", "Service"]);

const LAYER_CONSTRUCTORS = new Set([
  "die",
  "effect",
  "effectContext",
  "effectDiscard",
  "fail",
  "failCause",
  "fresh",
  "fromEffect",
  "fromFunction",
  "merge",
  "mergeAll",
  "mock",
  "scoped",
  "scopedContext",
  "scopedDiscard",
  "succeed",
  "succeedContext",
  "suspend",
  "sync",
  "syncContext",
  "unwrap",
  "unwrapEffect",
  "unwrapScoped",
]);

type EffectBinding =
  | "contextModule"
  | "effectNamespace"
  | "layerConstructor"
  | "layerEmpty"
  | "layerModule"
  | "other"
  | "serviceConstructor";

const sliceOf = (file: string) => file.split("/")[0] ?? "";

const isEntry = (file: string, slice: string) =>
  file === `${slice}/${slice}.ts`;

export const isDeclaredSliceEntry = (file: string) => {
  const slice = sliceOf(file);

  return entryDependencies.has(slice) && isEntry(file, slice);
};

const extensionSubstitutions = new Map([
  [".cjs", [".cts", ".d.cts"]],
  [".js", [".ts", ".tsx", ".d.ts"]],
  [".jsx", [".tsx", ".d.ts"]],
  [".mjs", [".mts", ".d.mts"]],
]);

const localTarget = (target: string, files: ReadonlySet<string>) => {
  const extension = path.posix.extname(target);
  const stem = target.slice(0, target.length - extension.length);
  const substitutions = extensionSubstitutions.get(extension);

  const candidates = substitutions
    ? substitutions.map((suffix) => `${stem}${suffix}`)
    : [target, `${target}.ts`, path.posix.join(target, "index.ts")];

  return candidates.find((candidate) => files.has(candidate)) ?? target;
};

const sourceFiles = () =>
  new Set(
    readdirSync(srcRoot, { recursive: true, withFileTypes: true }).flatMap(
      (entry) =>
        entry.isFile() && /\.(?:ts|tsx|mts|cts)$/u.test(entry.name)
          ? [
              normalizeSeparators(
                path.relative(srcRoot, path.join(entry.parentPath, entry.name))
              ),
            ]
          : []
    )
  );

const tsStringText = (node: TsNode | undefined): string | undefined => {
  if (!node) {
    return;
  }

  if (ast.isStringLiteral(node) || ast.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
};

const tsPropertyName = (name: PropertyName | undefined): string | undefined => {
  if (!name) {
    return;
  }

  if (ast.isIdentifier(name)) {
    return name.text;
  }

  if (ast.isComputedPropertyName(name)) {
    return tsStringText(name.expression);
  }

  return tsStringText(name);
};

interface TsModuleReference {
  readonly isTypeOnly: boolean;
  readonly specifier: string;
}

const isImportDeclTypeOnly = (node: ImportDeclaration) => {
  const clause = node.importClause;

  if (!clause) {
    return false;
  }

  if (clause.phaseModifier === SyntaxKind.TypeKeyword) {
    return true;
  }

  const bindings = clause.namedBindings;

  return (
    !clause.name &&
    bindings !== undefined &&
    ast.isNamedImports(bindings) &&
    bindings.elements.length > 0 &&
    bindings.elements.every((element) => element.isTypeOnly)
  );
};

const isExportDeclTypeOnly = (node: ExportDeclaration) => {
  if (node.isTypeOnly) {
    return true;
  }

  const clause = node.exportClause;

  return (
    clause !== undefined &&
    ast.isNamedExports(clause) &&
    clause.elements.length > 0 &&
    clause.elements.every((element) => element.isTypeOnly)
  );
};

const extractTsModuleReferences = (
  source: SourceFile
): readonly TsModuleReference[] => {
  const references: TsModuleReference[] = [];

  const record = (specifier: string | undefined, isTypeOnly: boolean) => {
    if (specifier !== undefined) {
      references.push({ isTypeOnly, specifier });
    }
  };

  const visit = (node: TsNode) => {
    if (ast.isImportDeclaration(node)) {
      record(tsStringText(node.moduleSpecifier), isImportDeclTypeOnly(node));
    } else if (ast.isExportDeclaration(node) && node.moduleSpecifier) {
      record(tsStringText(node.moduleSpecifier), isExportDeclTypeOnly(node));
    } else if (
      ast.isImportEqualsDeclaration(node) &&
      ast.isExternalModuleReference(node.moduleReference)
    ) {
      record(
        tsStringText(node.moduleReference.expression),
        Boolean(node.isTypeOnly)
      );
    } else if (
      ast.isImportTypeNode(node) &&
      ast.isLiteralTypeNode(node.argument)
    ) {
      record(tsStringText(node.argument.literal), true);
    } else if (
      ast.isCallExpression(node) &&
      node.expression.kind === SyntaxKind.ImportKeyword
    ) {
      const [first] = node.arguments;
      record(tsStringText(first), false);
    }

    node.forEachChild(visit);
  };

  source.forEachChild(visit);

  return references;
};

const stepEffectBinding = (
  base: EffectBinding,
  member: string
): EffectBinding => {
  if (base === "effectNamespace") {
    if (member === "Context") {
      return "contextModule";
    }

    if (member === "Layer") {
      return "layerModule";
    }

    return "other";
  }

  if (base === "contextModule") {
    return SERVICE_CONSTRUCTORS.has(member) ? "serviceConstructor" : "other";
  }

  if (base === "layerModule") {
    if (member === "empty") {
      return "layerEmpty";
    }

    return LAYER_CONSTRUCTORS.has(member) ? "layerConstructor" : "other";
  }

  return "other";
};

const importBindingFor = (
  moduleName: string,
  importedName: string
): EffectBinding | undefined => {
  if (moduleName === "effect") {
    if (importedName === "Context") {
      return "contextModule";
    }

    if (importedName === "Layer") {
      return "layerModule";
    }

    return;
  }

  if (moduleName === "effect/Context") {
    return SERVICE_CONSTRUCTORS.has(importedName)
      ? "serviceConstructor"
      : undefined;
  }

  if (moduleName === "effect/Layer") {
    if (importedName === "empty") {
      return "layerEmpty";
    }

    return LAYER_CONSTRUCTORS.has(importedName)
      ? "layerConstructor"
      : undefined;
  }
};

const namespaceBindingFor = (moduleName: string): EffectBinding | undefined => {
  if (moduleName === "effect") {
    return "effectNamespace";
  }

  if (moduleName === "effect/Context") {
    return "contextModule";
  }

  if (moduleName === "effect/Layer") {
    return "layerModule";
  }
};

const collectEffectImportBindings = (source: SourceFile) => {
  const bindings = new Map<string, EffectBinding>();

  for (const statement of source.statements) {
    if (ast.isImportDeclaration(statement)) {
      const moduleName = tsStringText(statement.moduleSpecifier);
      const clause = statement.importClause;

      if (
        !moduleName ||
        !clause ||
        clause.phaseModifier === SyntaxKind.TypeKeyword
      ) {
        continue;
      }

      const named = clause.namedBindings;

      if (!named) {
        continue;
      }

      if (ast.isNamespaceImport(named)) {
        const kind = namespaceBindingFor(moduleName);

        if (kind) {
          bindings.set(named.name.text, kind);
        }

        continue;
      }

      if (ast.isNamedImports(named)) {
        for (const element of named.elements) {
          if (element.isTypeOnly) {
            continue;
          }

          const imported = (element.propertyName ?? element.name).text;
          const kind = importBindingFor(moduleName, imported);

          if (kind) {
            bindings.set(element.name.text, kind);
          }
        }
      }

      continue;
    }

    if (
      ast.isImportEqualsDeclaration(statement) &&
      !statement.isTypeOnly &&
      ast.isExternalModuleReference(statement.moduleReference)
    ) {
      const moduleName = tsStringText(statement.moduleReference.expression);
      const kind = moduleName ? namespaceBindingFor(moduleName) : undefined;

      if (kind) {
        bindings.set(statement.name.text, kind);
      }
    }
  }

  return bindings;
};

const unwrapTsExpression = (expression: Expression): Expression => {
  if (
    ast.isParenthesizedExpression(expression) ||
    ast.isAsExpression(expression) ||
    ast.isTypeAssertion(expression) ||
    ast.isSatisfiesExpression(expression) ||
    ast.isNonNullExpression(expression)
  ) {
    return unwrapTsExpression(expression.expression);
  }

  return expression;
};

const unwrapCallChain = (expression: Expression): Expression => {
  let current = unwrapTsExpression(expression);

  while (ast.isCallExpression(current)) {
    current = unwrapTsExpression(current.expression);
  }

  return current;
};

const bindParameterNames = (
  node: TsNode | undefined,
  scope: Map<string, EffectBinding>
) => {
  if (!node) {
    return;
  }

  if (ast.isIdentifier(node)) {
    scope.set(node.text, "other");

    return;
  }

  if (ast.isObjectBindingPattern(node) || ast.isArrayBindingPattern(node)) {
    for (const element of node.elements) {
      if (ast.isBindingElement(element)) {
        bindParameterNames(element.name, scope);
      }
    }
  }
};

const isIgnoredNode = (node: TsNode) =>
  ast.isImportDeclaration(node) ||
  ast.isImportEqualsDeclaration(node) ||
  ast.isTypeAliasDeclaration(node) ||
  ast.isInterfaceDeclaration(node) ||
  ast.isTypeParameterDeclaration(node) ||
  ast.isTypeNode(node);

const isFunctionLike = (node: TsNode) =>
  ast.isFunctionDeclaration(node) ||
  ast.isFunctionExpression(node) ||
  ast.isArrowFunction(node) ||
  ast.isMethodDeclaration(node) ||
  ast.isConstructorDeclaration(node) ||
  ast.isGetAccessorDeclaration(node) ||
  ast.isSetAccessorDeclaration(node);

export const definesServiceOrLayer = (source: SourceFile): boolean => {
  const rootBindings = collectEffectImportBindings(source);

  if (rootBindings.size === 0) {
    return false;
  }

  const scopes: Map<string, EffectBinding>[] = [rootBindings];
  let found = false;

  const lookup = (name: string): EffectBinding => {
    for (let index = scopes.length - 1; index >= 0; index -= 1) {
      const value = scopes[index]?.get(name);

      if (value !== undefined) {
        return value;
      }
    }

    return "other";
  };

  const currentScope = () => {
    const scope = scopes.at(-1);
    assert.ok(scope);

    return scope;
  };

  const resolveExpr = (expression: Expression): EffectBinding => {
    const node = unwrapTsExpression(expression);

    if (ast.isIdentifier(node)) {
      return lookup(node.text);
    }

    if (ast.isPropertyAccessExpression(node)) {
      return stepEffectBinding(resolveExpr(node.expression), node.name.text);
    }

    if (ast.isElementAccessExpression(node)) {
      const prop = tsStringText(node.argumentExpression);

      return prop === undefined
        ? "other"
        : stepEffectBinding(resolveExpr(node.expression), prop);
    }

    return "other";
  };

  const bindVariableDeclaration = (node: VariableDeclaration) => {
    const scope = currentScope();

    if (ast.isIdentifier(node.name)) {
      scope.set(
        node.name.text,
        node.initializer ? resolveExpr(node.initializer) : "other"
      );

      return;
    }

    if (ast.isObjectBindingPattern(node.name)) {
      const base = node.initializer ? resolveExpr(node.initializer) : "other";

      for (const element of node.name.elements) {
        if (element.name && ast.isIdentifier(element.name)) {
          const prop = element.propertyName
            ? tsPropertyName(element.propertyName)
            : element.name.text;

          scope.set(
            element.name.text,
            prop === undefined ? "other" : stepEffectBinding(base, prop)
          );
        } else {
          bindParameterNames(element.name, scope);
        }
      }

      return;
    }

    bindParameterNames(node.name, scope);
  };

  const visitWithScope = (
    node: TsNode,
    seed?: (scope: Map<string, EffectBinding>) => void
  ) => {
    const scope = new Map<string, EffectBinding>();
    seed?.(scope);
    scopes.push(scope);

    try {
      node.forEachChild(visit);
    } finally {
      scopes.pop();
    }
  };

  const triggersServiceOrLayer = (node: TsNode) => {
    if (ast.isHeritageClause(node)) {
      return node.types.some(
        (heritageType) =>
          ast.isExpressionWithTypeArguments(heritageType) &&
          resolveExpr(unwrapCallChain(heritageType.expression)) ===
            "serviceConstructor"
      );
    }

    if (ast.isCallExpression(node)) {
      const calleeKind = resolveExpr(node.expression);

      return (
        calleeKind === "serviceConstructor" || calleeKind === "layerConstructor"
      );
    }

    if (
      ast.isPropertyAccessExpression(node) ||
      ast.isElementAccessExpression(node)
    ) {
      return resolveExpr(node) === "layerEmpty";
    }

    return (
      ast.isIdentifier(node) &&
      lookup(node.text) === "layerEmpty" &&
      !ast.isPropertyAccessExpression(node.parent)
    );
  };

  const visit = (node: TsNode) => {
    if (found || isIgnoredNode(node)) {
      return;
    }

    if (ast.isVariableDeclaration(node)) {
      if (node.initializer) {
        visit(node.initializer);
      }

      bindVariableDeclaration(node);

      return;
    }

    if (ast.isBlock(node)) {
      visitWithScope(node);

      return;
    }

    if (isFunctionLike(node)) {
      if (ast.isFunctionDeclaration(node) && node.name) {
        currentScope().set(node.name.text, "other");
      }

      visitWithScope(node, (scope) => {
        if (ast.isFunctionExpression(node) && node.name) {
          scope.set(node.name.text, "other");
        }

        for (const param of node.parameters) {
          bindParameterNames(param.name, scope);
        }
      });

      return;
    }

    if (ast.isCatchClause(node)) {
      visitWithScope(node, (scope) => {
        if (node.variableDeclaration) {
          bindParameterNames(node.variableDeclaration.name, scope);
        }
      });

      return;
    }

    if (triggersServiceOrLayer(node)) {
      found = true;

      return;
    }

    node.forEachChild(visit);
  };

  source.forEachChild(visit);

  return found;
};

interface ModuleClassification {
  readonly clientsReachingValue: ReadonlyMap<string, readonly string[]>;
  readonly files: ReadonlySet<string>;
  readonly primitives: ReadonlyMap<string, readonly string[]>;
}

const computeClientReachableValue = (
  files: ReadonlySet<string>,
  valueEdges: ReadonlyMap<string, readonly string[]>
) => {
  const reaching = new Map<string, string[]>();

  for (const client of clientAllowlists.keys()) {
    if (!files.has(client)) {
      continue;
    }

    const visited = new Set<string>([client]);
    const queue = [client];

    while (queue.length > 0) {
      const current = queue.shift();

      if (current === undefined) {
        break;
      }

      const list = reaching.get(current) ?? [];
      list.push(client);
      reaching.set(current, list);

      for (const next of valueEdges.get(current) ?? []) {
        if (files.has(next) && !visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
  }

  return reaching;
};

export const classifySourceFiles = (
  sources: ReadonlyMap<string, SourceFile>
): ModuleClassification => {
  const files = new Set(sources.keys());
  const candidates = new Map<string, readonly string[]>();
  const valueEdges = new Map<string, readonly string[]>();

  for (const [file, source] of sources) {
    const references = extractTsModuleReferences(source);
    const allLocal: string[] = [];
    const valueLocal: string[] = [];
    let onlyPrimitiveExternals = true;

    for (const reference of references) {
      const local = localPathOf(file, reference.specifier);

      if (local !== undefined) {
        const target = localTarget(local, files);
        allLocal.push(target);

        if (!reference.isTypeOnly) {
          valueLocal.push(target);
        }
      } else if (!primitivePackage.test(reference.specifier)) {
        onlyPrimitiveExternals = false;
      }
    }

    valueEdges.set(file, valueLocal);

    const eligiblePrimitive =
      !isEntry(file, sliceOf(file)) &&
      (file.includes("/") || file === "exclusions.ts");

    if (
      eligiblePrimitive &&
      onlyPrimitiveExternals &&
      !definesServiceOrLayer(source)
    ) {
      candidates.set(file, allLocal);
    }
  }

  // Start with every eligible file so type-only cycles can remain primitive.
  let previousSize: number;

  do {
    previousSize = candidates.size;

    for (const [file, dependencies] of candidates) {
      if (dependencies.some((dependency) => !candidates.has(dependency))) {
        candidates.delete(file);
      }
    }
  } while (candidates.size < previousSize);

  return {
    clientsReachingValue: computeClientReachableValue(files, valueEdges),
    files,
    primitives: candidates,
  };
};

const classifyRepoModules = (): ModuleClassification => {
  const files = sourceFiles();
  const config = fileURLToPath(new URL("tsconfig.json", packageRoot));
  const api = new API({ cwd: fileURLToPath(packageRoot) });

  try {
    using snapshot = api.createSnapshot({ openProjects: [config] });
    const project = snapshot.getConfiguredProject(config);
    assert.ok(project);

    const sources = new Map<string, SourceFile>();

    for (const file of files) {
      const source = project.program.getSourceFile(path.resolve(srcRoot, file));
      assert.ok(source, `Could not read Directorate source module ${file}`);
      sources.set(file, source);
    }

    return classifySourceFiles(sources);
  } finally {
    api.close();
  }
};

let cachedModules: ModuleClassification | undefined;

export const createModuleBoundariesRule = (
  getModules: () => ModuleClassification
) =>
  defineRule({
    create(context) {
      const file = sourcePathOf(context.cwd, context.filename);

      if (!isSourcePath(file)) {
        return {};
      }

      const { clientsReachingValue, files, primitives } = getModules();
      const from = sliceOf(file);
      const isClient = clientAllowlists.has(file);
      const reachingClients = clientsReachingValue.get(file) ?? [];
      const clients = isClient ? [file] : reachingClients;

      const clientFix = (target: string, isTypeOnly: boolean) => {
        if (
          !isTypeOnly &&
          clients.every((client) =>
            isClientPackageAllowed(client, target, true)
          )
        ) {
          return `Use a type-only import from "${target}" for types; keep runtime calls on the server.`;
        }

        const rpc = primitives.has("settings/rpc.ts")
          ? ' For settings operations, use the RPC contract in "#settings/rpc.ts".'
          : "";

        return `Keep the dependency on the server side of the client boundary (${clients.map((client) => `src/${client}`).join(", ")}); share data through a local primitive.${rpc}`;
      };

      const portFix = files.has("index.ts")
        ? "Declare a consumer-owned port and wire it at src/index.ts."
        : "Declare a consumer-owned port and wire it at the composition root.";

      const check = ({ isTypeOnly, node, specifier }: ModuleReference) => {
        const report = (
          messageId:
            | "clientRuntimeImport"
            | "crossSliceInternal"
            | "disallowedEntryImport",
          target: string,
          fix: string
        ) => {
          context.report({
            data: { fix, importer: `src/${file}`, target },
            messageId,
            node,
          });
        };

        const local = localPathOf(file, specifier);

        if (local === undefined) {
          if (
            !clients.every((client) =>
              isClientPackageAllowed(client, specifier, isTypeOnly)
            )
          ) {
            report(
              "clientRuntimeImport",
              specifier,
              clientFix(specifier, isTypeOnly)
            );
          }

          return;
        }

        const target = localTarget(local, files);

        const resolved = files.has(target)
          ? `src/${target}`
          : `${path.posix.normalize(`src/${target}`)} (outside the indexed source modules)`;

        const to = sliceOf(target);

        if (from !== to && entryDependencies.has(to)) {
          const mayImportEntry =
            compositionRoots.has(file) ||
            entryDependencies.get(from)?.includes(to);

          if (isEntry(target, to)) {
            if (!mayImportEntry) {
              report(
                "disallowedEntryImport",
                resolved,
                clients.length > 0 ? clientFix(target, isTypeOnly) : portFix
              );
            }
          } else if (!primitives.has(target)) {
            const entry = `${to}/${to}.ts`;

            const fix =
              mayImportEntry && files.has(entry)
                ? `Use the owning slice's public entry "#${entry}"; expose a named capability there if needed.`
                : portFix;

            report(
              "crossSliceInternal",
              resolved,
              clients.length > 0
                ? clientFix(target, isTypeOnly)
                : `For shared data or pure policy, import from a primitive owned by ${to}/ (extract it there if needed). For runtime behavior: ${fix}`
            );
          }
        } else if (
          (isClient || (reachingClients.length > 0 && !isTypeOnly)) &&
          !primitives.has(target)
        ) {
          report(
            "clientRuntimeImport",
            resolved,
            clientFix(target, isTypeOnly)
          );
        }
      };

      return moduleReferenceVisitors(check);
    },
    meta: {
      docs: {
        description:
          "Enforce Directorate slice interfaces, runtime dependency bands, and client import boundaries.",
      },
      messages: {
        clientRuntimeImport:
          'Importer "{{importer}}" cannot use "{{target}}" across the client boundary. {{fix}}',
        crossSliceInternal:
          'Importer "{{importer}}" cannot reach into the internals of "{{target}}". {{fix}}',
        disallowedEntryImport:
          'Importer "{{importer}}" cannot use runtime entry "{{target}}" from its dependency band. {{fix}}',
      },
      type: "problem",
    },
  });

export const moduleBoundariesRule = createModuleBoundariesRule(() => {
  cachedModules ??= classifyRepoModules();

  return cachedModules;
});
