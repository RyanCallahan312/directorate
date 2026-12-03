// Who imports each export of src/: production code, tests only, tooling, or nobody. An export nothing outside its
// module imports should not be an export; one only tests import is either a reviewed test seam or a test that reaches
// past the public route.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { SyntaxKind } from "typescript/unstable/ast";
import type { Identifier, Node, SourceFile } from "typescript/unstable/ast";
import * as ast from "typescript/unstable/ast/is";
import type { Project, Symbol as TsSymbol } from "typescript/unstable/sync";

import { walk } from "./architecture-semantic-project.ts";

export type Consumer = "src" | "test" | "tooling";

export interface ExportUsage {
  /** Module path relative to srcRoot, with `/` separators. */
  readonly module: string;
  readonly name: string;
  /** Who imports it, sorted; empty when nothing outside its own module does. */
  readonly consumers: readonly Consumer[];
}

export interface UsageScope {
  readonly srcRoot: string;
  /** Directories and files whose imports count as test consumers. */
  readonly testRoots: readonly string[];
  /** `module#name` exports the host loads by name, which no source file imports. */
  readonly roots: readonly string[];
  /** Files outside the TypeScript project whose static imports count: tooling configs and `.ts.txt` control fixtures. */
  readonly textConsumers?: readonly { file: string; consumer: Consumer }[];
}

/** Every export of a module, as a namespace import or `export *` takes them. */
const ALL = "*";

interface Binding {
  readonly target: string;
  readonly name: string;
}

interface Use extends Binding {
  readonly consumer: Consumer;
}

const key = (file: string, name: string) => `${file}\u0000${name}`;

const within = (root: string, file: string) =>
  file === root || file.startsWith(`${root}${path.sep}`);

const textOf = (node: Node | undefined) =>
  node && (ast.isIdentifier(node) || ast.isStringLiteral(node))
    ? node.text
    : undefined;

/** The module a relative specifier names, without the `?copy=` or `#` suffix a fresh module copy adds. */
const resolveFrom = (file: string, specifier: string | undefined) =>
  specifier?.startsWith(".")
    ? path.resolve(path.dirname(file), specifier.replace(/[?#].*$/u, ""))
    : undefined;

/** A string specifier, or the literal head of a template one (`../src/x.ts?copy=${copy}`). */
const literalSpecifier = (node: Node | undefined) => {
  if (node === undefined) {
    return;
  }

  if (ast.isStringLiteral(node) || ast.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }

  return ast.isTemplateExpression(node) ? node.head.text : undefined;
};

/** The names `const { a, b: c } = await import(...)` takes, or undefined when the result is not destructured. */
const destructuredNames = (call: Node) => {
  let site = call.parent;

  while (
    site &&
    (ast.isAwaitExpression(site) ||
      site.kind === SyntaxKind.ParenthesizedExpression)
  ) {
    site = site.parent;
  }

  if (
    site === undefined ||
    !ast.isVariableDeclaration(site) ||
    !ast.isObjectBindingPattern(site.name)
  ) {
    return;
  }

  return site.name.elements.flatMap((element) => {
    const name = textOf(element.propertyName ?? element.name);

    return name === undefined ? [] : [name];
  });
};

/** What one import statement binds locally, and the names it takes. */
const importBindings = (file: string, statement: Node) => {
  const bindings = new Map<string, Binding>();

  if (!ast.isImportDeclaration(statement)) {
    return bindings;
  }

  const target = resolveFrom(file, literalSpecifier(statement.moduleSpecifier));
  const clause = statement.importClause;

  if (target === undefined || clause === undefined) {
    return bindings;
  }

  if (clause.name) {
    bindings.set(clause.name.text, { name: "default", target });
  }

  const named = clause.namedBindings;

  if (named && ast.isNamespaceImport(named)) {
    bindings.set(named.name.text, { name: ALL, target });
  } else if (named && ast.isNamedImports(named)) {
    for (const element of named.elements) {
      bindings.set(element.name.text, {
        name: textOf(element.propertyName ?? element.name) ?? "",
        target,
      });
    }
  }

  return bindings;
};

/** Each re-export of an export declaration: `exported` is reached through `origin`. */
const reExports = (
  file: string,
  statement: Node,
  bindings: ReadonlyMap<string, Binding>
) => {
  if (!ast.isExportDeclaration(statement)) {
    return [];
  }

  const target = resolveFrom(file, literalSpecifier(statement.moduleSpecifier));
  const clause = statement.exportClause;

  if (clause === undefined || !ast.isNamedExports(clause)) {
    return target === undefined
      ? []
      : [{ exported: ALL, origin: { name: ALL, target } }];
  }

  return clause.elements.flatMap((element) => {
    const local = textOf(element.propertyName ?? element.name) ?? "";

    const origin =
      target === undefined ? bindings.get(local) : { name: local, target };

    return origin === undefined
      ? []
      : [{ exported: textOf(element.name) ?? "", origin }];
  });
};

/** The names a namespace binding's identifier reaches: one member, or all of them when the namespace escapes whole. */
const namespaceMember = (node: Identifier) => {
  const { parent } = node;

  if (
    parent === undefined ||
    ast.isNamespaceImport(parent) ||
    parent.kind === SyntaxKind.TypeQuery
  ) {
    return;
  }

  if (ast.isPropertyAccessExpression(parent) && parent.expression === node) {
    return parent.name.text;
  }

  if (ast.isQualifiedName(parent) && parent.left === node) {
    return textOf(parent.right) ?? ALL;
  }

  return ALL;
};

/** Names reached through namespace imports, and the names destructured from dynamic imports. */
const syntacticUses = (
  source: SourceFile,
  namespaces: ReadonlyMap<string, Binding>
) =>
  [...walk(source)].flatMap((node): Binding[] => {
    if (
      ast.isCallExpression(node) &&
      node.expression.kind === SyntaxKind.ImportKeyword
    ) {
      const target = resolveFrom(
        source.fileName,
        literalSpecifier(node.arguments[0])
      );

      return target === undefined
        ? []
        : (destructuredNames(node) ?? []).map((name) => ({ name, target }));
    }

    const binding = ast.isIdentifier(node)
      ? namespaces.get(node.text)
      : undefined;

    const name =
      binding && ast.isIdentifier(node) ? namespaceMember(node) : undefined;

    return binding && name ? [{ name, target: binding.target }] : [];
  });

/** The member name of a property access or a qualified name. */
const memberName = (node: Node) => {
  if (ast.isPropertyAccessExpression(node)) {
    return node.name;
  }

  return ast.isQualifiedName(node) ? node.right : undefined;
};

/** The member names of property accesses and qualified names, as the checker can resolve them. */
const memberNames = (source: SourceFile, candidates: ReadonlySet<string>) =>
  [...walk(source)].flatMap((node) => {
    const name = memberName(node);

    return name && ast.isIdentifier(name) && candidates.has(name.text)
      ? [name]
      : [];
  });

/** Object patterns that take a candidate name, as `const { X } = await loadCopy()` takes one from a module copy. */
const destructuringPatterns = (
  source: SourceFile,
  candidates: ReadonlySet<string>
) =>
  [...walk(source)].flatMap((node) => {
    if (!ast.isObjectBindingPattern(node)) {
      return [];
    }

    const names = node.elements.flatMap((element) => {
      const name = textOf(element.propertyName ?? element.name);

      return name !== undefined && candidates.has(name) ? [name] : [];
    });

    return names.length > 0 ? [{ names, pattern: node }] : [];
  });

const isModuleSymbol = (symbol: TsSymbol | undefined) =>
  symbol?.name.startsWith('"') ?? false;

/** The module export a resolved member is, when it is one: a typed dynamic import or a `typeof` namespace reaches it. */
const exportOfMember = (
  symbol: TsSymbol | undefined,
  modules: ReadonlyMap<string, string>
): Binding | undefined => {
  const target = symbol?.declarations
    .map((declaration) => modules.get(declaration.path.toLowerCase()))
    .find((file) => file !== undefined);

  return symbol && target && isModuleSymbol(symbol.getParent())
    ? { name: symbol.name, target }
    : undefined;
};

/** The symbols a file's member accesses and destructuring patterns resolve to, where their names could be exports. */
const resolvedMembers = (
  { checker }: Project,
  source: SourceFile,
  candidates: ReadonlySet<string>
) => {
  const names = memberNames(source, candidates);
  const patterns = destructuringPatterns(source, candidates);

  const types =
    patterns.length > 0
      ? checker.getTypeAtLocation(patterns.map(({ pattern }) => pattern))
      : [];

  return [
    ...(names.length > 0 ? checker.getSymbolAtLocation(names) : []),
    ...patterns.flatMap(({ names: taken }, index) => {
      const type = types[index];

      return type
        ? checker
            .getPropertiesOfType(type)
            .filter(({ name }) => taken.includes(name))
        : [];
    }),
  ];
};

const STATIC_IMPORT =
  /import\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?\{(?<names>[^}]*)\}\s*from\s*["'](?<specifier>[^"']+)["']/gu;

/** The named imports of a file the compiler does not see. */
const textImports = (file: string) =>
  [...readFileSync(file, "utf-8").matchAll(STATIC_IMPORT)].flatMap(
    ({ groups }) => {
      const target = resolveFrom(file, groups?.specifier);

      return target === undefined
        ? []
        : (groups?.names ?? "").split(",").flatMap((part) => {
            const name = part
              .replace(/^\s*type\s+/u, "")
              .split(/\s+as\s+/u)[0]
              ?.trim();

            return name ? [{ name, target }] : [];
          });
    }
  );

/** Marks names used and follows re-exports from each export to the module that declares it. */
const usageLedger = (exportsOf: ReadonlyMap<string, ReadonlySet<string>>) => {
  const forwards = new Map<string, string[]>();
  const used = new Map<string, Set<Consumer>>();
  const pending: { at: string; consumer: Consumer }[] = [];

  const namesOf = (target: string, name: string) =>
    name === ALL ? [...(exportsOf.get(target) ?? [])] : [name];

  return {
    consumersOf: (file: string, name: string) =>
      [...(used.get(key(file, name)) ?? [])].toSorted(),

    forward: (from: string, exported: string, origin: Binding) => {
      const links =
        exported === ALL
          ? namesOf(origin.target, ALL).map((name) => [name, [name]] as const)
          : [[exported, namesOf(origin.target, origin.name)] as const];

      for (const [name, reached] of links) {
        forwards.set(key(from, name), [
          ...(forwards.get(key(from, name)) ?? []),
          ...reached.map((each) => key(origin.target, each)),
        ]);
      }
    },

    settle: () => {
      for (let next = pending.pop(); next; next = pending.pop()) {
        const consumers = used.get(next.at) ?? new Set<Consumer>();

        if (!consumers.has(next.consumer)) {
          consumers.add(next.consumer);
          used.set(next.at, consumers);

          for (const at of forwards.get(next.at) ?? []) {
            pending.push({ at, consumer: next.consumer });
          }
        }
      }
    },

    use: ({ consumer, name, target }: Use) => {
      if (exportsOf.has(target)) {
        for (const each of namesOf(target, name)) {
          pending.push({ at: key(target, each), consumer });
        }
      }
    },
  };
};

type Ledger = ReturnType<typeof usageLedger>;

/** Identifiers a file uses, leaving out its import and export specifiers: an import only re-exported is not a use. */
const referencedNames = (source: SourceFile) =>
  new Set(
    [...walk(source)].flatMap((node) =>
      ast.isIdentifier(node) &&
      node.parent &&
      !ast.isImportSpecifier(node.parent) &&
      !ast.isImportClause(node.parent) &&
      !ast.isExportSpecifier(node.parent)
        ? [node.text]
        : []
    )
  );

/** Records one consumer file's imports, re-exports, namespace members and dynamic imports. */
const scanConsumer = (
  ledger: Ledger,
  source: SourceFile,
  consumer: Consumer,
  self: string | undefined
) => {
  const file = source.fileName;

  const use = (binding: Binding) => {
    if (binding.target !== self) {
      ledger.use({ ...binding, consumer });
    }
  };

  const bindings = new Map(
    source.statements.flatMap((statement) => [
      ...importBindings(file, statement),
    ])
  );

  const referenced = referencedNames(source);

  for (const [local, binding] of bindings) {
    if (binding.name !== ALL && referenced.has(local)) {
      use(binding);
    }
  }

  for (const statement of source.statements) {
    for (const { exported, origin } of reExports(file, statement, bindings)) {
      if (self === undefined) {
        use(origin);
      } else {
        ledger.forward(self, exported, origin);
      }
    }
  }

  const namespaces = new Map(
    [...bindings].filter(([, binding]) => binding.name === ALL)
  );

  for (const binding of syntacticUses(source, namespaces)) {
    use(binding);
  }
};

const sourceFilesOf = ({ program }: Project) =>
  program.getSourceFileNames().flatMap((name) => {
    const source = program.getSourceFile(name);

    return source ? [source] : [];
  });

/** Every export under srcRoot with the consumers that reach it, sorted by module and name. */
export const exportUsage = (
  project: Project,
  scope: UsageScope
): ExportUsage[] => {
  const { checker } = project;
  const { srcRoot } = scope;
  const sources = sourceFilesOf(project);

  const exportsOf = new Map(
    sources
      .filter(
        ({ fileName }) => within(srcRoot, fileName) && /\.tsx?$/u.test(fileName)
      )
      .map((source) => {
        const symbol = checker.getSymbolAtLocation(source);
        const names = symbol ? checker.getExportsOfModule(symbol) : [];

        return [source.fileName, new Set(names.map(({ name }) => name))];
      })
  );

  const modules = new Map(
    [...exportsOf.keys()].map((file) => [file.toLowerCase(), file])
  );

  const candidates = new Set(
    [...exportsOf.values()].flatMap((names) => [...names])
  );

  const ledger = usageLedger(exportsOf);

  const consumerOf = (file: string): Consumer | undefined => {
    if (within(srcRoot, file)) {
      return "src";
    }

    return scope.testRoots.some((root) => within(root, file))
      ? "test"
      : undefined;
  };

  for (const source of sources) {
    const consumer = consumerOf(source.fileName);
    const self = exportsOf.has(source.fileName) ? source.fileName : undefined;

    if (consumer === undefined) {
      continue;
    }

    scanConsumer(ledger, source, consumer, self);

    for (const reached of resolvedMembers(project, source, candidates)) {
      const binding = exportOfMember(reached, modules);

      if (binding && binding.target !== self) {
        ledger.use({ ...binding, consumer });
      }
    }
  }

  for (const { consumer, file } of scope.textConsumers ?? []) {
    for (const binding of textImports(file)) {
      ledger.use({ ...binding, consumer });
    }
  }

  for (const root of scope.roots) {
    const [module = "", name = "default"] = root.split("#");

    ledger.use({ consumer: "src", name, target: path.join(srcRoot, module) });
  }

  ledger.settle();

  return [...exportsOf]
    .flatMap(([file, names]) =>
      [...names].map((name): ExportUsage => ({
        consumers: ledger.consumersOf(file, name),
        module: path.relative(srcRoot, file).split(path.sep).join("/"),
        name,
      }))
    )
    .toSorted(
      (a, b) => a.module.localeCompare(b.module) || a.name.localeCompare(b.name)
    );
};

const labelled = (
  usages: readonly ExportUsage[],
  keep: (consumers: readonly Consumer[]) => boolean
) =>
  usages.flatMap(({ consumers, module, name }) =>
    keep(consumers) ? [`${module}#${name}`] : []
  );

/** Exports nothing outside their own module imports. */
export const unusedExports = (usages: readonly ExportUsage[]) =>
  labelled(usages, (consumers) => consumers.length === 0);

/** Exports that only tests import. */
export const testOnlyExports = (usages: readonly ExportUsage[]) =>
  labelled(
    usages,
    (consumers) => consumers.length === 1 && consumers[0] === "test"
  );

/** The `.ts.txt` control fixtures under root, whose imports the compiler never sees. */
export const controlFixtures = (root: string): string[] =>
  readdirSync(root, { recursive: true, withFileTypes: true })
    .flatMap((entry) =>
      entry.isFile() && entry.name.endsWith(".ts.txt")
        ? [path.join(entry.parentPath, entry.name)]
        : []
    )
    .toSorted();
