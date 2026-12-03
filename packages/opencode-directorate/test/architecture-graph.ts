// The import graph of src/ and the rules ARCHITECTURE.md sets on it ("Layout", "Slice anatomy", "Dependency bands"), and
// the files and primitive modules its Layout block lists.
// Modules are named by their path under src/ ("seal/record.ts"). The scanner is a regex over oxfmt-formatted source; the
// checker takes the graph in memory, so architecture.test.ts can exercise it on tiny graphs as well as on src/.
import { globSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Schema } from "effect";
import type { Node, SourceFile } from "typescript/unstable/ast";
import * as ast from "typescript/unstable/ast/is";
import { API, SymbolFlags } from "typescript/unstable/sync";
import type {
  APIOptions,
  Project,
  Symbol as TsSymbol,
} from "typescript/unstable/sync";

export interface ImportRef {
  /** A module path under src/ for relative imports (it may start with "../" if it escapes src/), else the bare specifier. */
  readonly target: string;
  readonly local: boolean;
  /** `import type`, `export type`, or every specifier marked `type`: erased when the module runs. */
  readonly typeOnly: boolean;
}

export interface Module {
  readonly path: string;
  readonly imports: readonly ImportRef[];
  readonly exportsStar: boolean;
  /** Namespace imports the module re-exports by name (`import * as X from "…"; export { X };`). */
  readonly namespaceExports: readonly string[];
}

/** Bare specifiers a primitive may import beyond effect: the settings RPC definition is built with Rpc.define. */
export const PRIMITIVE_EXTRA_SPECIFIERS: ReadonlyMap<
  string,
  readonly string[]
> = new Map([["feature/settings/rpc.ts", ["@opencode/plugin/rpc"]]]);

/** The only files directly in src/. */
export const ROOT_MODULES: readonly string[] = [
  "index.ts",
  "composition.ts",
  "tui.ts",
  "gui.ts",
  "rpc.ts",
  "exclusions.ts",
];

/** Top-level directories under src/ that are slices themselves; feature/ and workflow/ hold one slice per directory. */
export const TOP_SLICES: ReadonlySet<string> = new Set([
  "platform",
  "records",
  "seal",
]);

const SLICE_GROUPS: ReadonlySet<string> = new Set(["feature", "workflow"]);

export interface Rules {
  readonly primitives: readonly string[];
  readonly primitiveExtras: ReadonlyMap<string, readonly string[]>;
  readonly bands: ReadonlyMap<string, number>;
}

// ---------------------------------------------------------------------------
// Scanning

const STATIC_IMPORT =
  /^(?:import|export)\s+(?<type>type\s+)?(?<clause>\*(?:\s+as\s+[\w$]+)?|\{[^}]*\}|[\w$]+(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+[\w$]+))?)\s+from\s+"(?<specifier>[^"]+)";?/gmu;

const SIDE_EFFECT_IMPORT = /^import\s+"(?<specifier>[^"]+)";?/gmu;

const DYNAMIC_IMPORT = /\bimport\(\s*"(?<specifier>[^"]+)"\s*\)/gu;

const EXPORT_STAR = /^export\s+(?:type\s+)?\*/mu;

const NAMESPACE_IMPORT =
  /^import\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?\*\s+as\s+(?<name>[\w$]+)\s+from\s/gmu;

/** `export { … }` without `from`: names declared or imported in the module itself. */
const LOCAL_EXPORT_LIST =
  /^export\s+(?:type\s+)?\{(?<names>[^}]*)\}(?!\s*from\s)/gmu;

/** The local names an `export { … }` list re-exports (`X`, `type X`, and `X as Y` all name `X`). */
const exportedLocals = (names: string) =>
  names
    .split(",")
    .map(
      (s) =>
        s
          .trim()
          .replace(/^type\s+/u, "")
          .split(/\s+as\s+/u)[0] ?? ""
    )
    .filter((s) => s !== "");

/** True when the clause is `{ ... }` and every specifier in it is marked `type`. */
const everySpecifierIsType = (clause: string) => {
  if (!clause.startsWith("{")) {
    return false;
  }

  const specifiers = clause
    .slice(1, -1)
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");

  return specifiers.length > 0 && specifiers.every((s) => /^type\s/u.test(s));
};

const reference = (from: string, specifier: string, typeOnly: boolean) => {
  if (!specifier.startsWith(".")) {
    return { local: false, target: specifier, typeOnly };
  }

  const target = path.posix.normalize(
    path.posix.join(path.posix.dirname(from), specifier)
  );

  return { local: true, target, typeOnly };
};

/** One module's imports and re-exports, from its source text. */
export const scanModule = (modulePath: string, source: string): Module => {
  const imports: ImportRef[] = [];

  for (const { groups } of source.matchAll(STATIC_IMPORT)) {
    imports.push(
      reference(
        modulePath,
        groups?.specifier ?? "",
        groups?.type !== undefined || everySpecifierIsType(groups?.clause ?? "")
      )
    );
  }

  for (const { groups } of source.matchAll(SIDE_EFFECT_IMPORT)) {
    imports.push(reference(modulePath, groups?.specifier ?? "", false));
  }

  for (const { groups } of source.matchAll(DYNAMIC_IMPORT)) {
    imports.push(reference(modulePath, groups?.specifier ?? "", false));
  }

  const namespaces = new Set(
    [...source.matchAll(NAMESPACE_IMPORT)].map(({ groups }) => groups?.name)
  );

  const namespaceExports = [...source.matchAll(LOCAL_EXPORT_LIST)].flatMap(
    ({ groups }) =>
      exportedLocals(groups?.names ?? "").filter((n) => namespaces.has(n))
  );

  return {
    exportsStar: EXPORT_STAR.test(source),
    imports,
    namespaceExports,
    path: modulePath,
  };
};

const listSources = (root: string, dir: string): string[] =>
  readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap(
    (entry) => {
      const relative = dir === "" ? entry.name : `${dir}/${entry.name}`;

      if (entry.isDirectory()) {
        return listSources(root, relative);
      }

      return /\.[cm]?[jt]sx?$/u.test(entry.name) ? [relative] : [];
    }
  );

/** Every source module under srcRoot, including unsupported extensions the inventory must reject. */
export const scanTree = (srcRoot: string): Module[] =>
  listSources(srcRoot, "")
    .toSorted()
    .map((p) => scanModule(p, readFileSync(path.join(srcRoot, p), "utf-8")));

// ---------------------------------------------------------------------------
// Classifying

export interface Placement {
  readonly kind: "root" | "entry" | "internal" | "unplaced";
  readonly primitive: boolean;
  /** The slice directory ("seal", "feature/ledger") for entries and internal modules. */
  readonly slice?: string;
}

/** The slice directory a module path sits in, if any. */
export const sliceOf = (modulePath: string) => {
  const parts = modulePath.split("/");
  const [top = ""] = parts;

  if (TOP_SLICES.has(top) && parts.length >= 2) {
    return top;
  }

  return SLICE_GROUPS.has(top) && parts.length >= 3
    ? `${top}/${parts[1]}`
    : undefined;
};

/** `<dir>/<basename(dir)>.ts`. */
export const entryOf = (slice: string) =>
  `${slice}/${path.posix.basename(slice)}.ts`;

export const placementOf = (rules: Rules, modulePath: string): Placement => {
  const primitive = rules.primitives.includes(modulePath);

  if (!modulePath.includes("/")) {
    return {
      kind: ROOT_MODULES.includes(modulePath) ? "root" : "unplaced",
      primitive,
    };
  }

  const slice = sliceOf(modulePath);

  if (slice === undefined) {
    return { kind: "unplaced", primitive };
  }

  return {
    kind: modulePath === entryOf(slice) ? "entry" : "internal",
    primitive,
    slice,
  };
};

// ---------------------------------------------------------------------------
// Checking

const PRIMITIVE_ONLY =
  "a primitive module may import only effect and other primitive modules";

const isEffect = (specifier: string) =>
  specifier === "effect" || specifier.startsWith("effect/");

/** The root modules that compose slices, each with the root modules it builds on besides slice entries. */
const COMPOSERS: ReadonlyMap<string, readonly string[]> = new Map([
  ["index.ts", ["composition.ts"]],
  ["composition.ts", []],
]);

/** Why a root module may not import a non-primitive module, if it may not. */
const rootViolations = (importer: string, imported: string, to: Placement) => {
  const composes = COMPOSERS.get(importer);

  if (composes !== undefined) {
    return to.kind === "entry" || composes.includes(imported)
      ? []
      : [`${importer} may import only slice entries and primitive modules`];
  }

  // tui.ts and gui.ts ask the settings RPC; rpc.ts itself is held to primitives.
  if (importer !== "rpc.ts" && imported === "rpc.ts") {
    return [];
  }

  return [`${importer} may import only primitive modules`];
};

/** Why a slice's entry or internal module may not import a non-primitive module, if it may not. */
const sliceViolations = (rules: Rules, from: Placement, to: Placement) => {
  if (to.kind === "root") {
    return ["a slice module may not import a package entry"];
  }

  if (from.slice === to.slice) {
    return [];
  }

  if (to.kind === "internal") {
    return [`internal to ${to.slice}: import its entry or a primitive instead`];
  }

  const fromBand = rules.bands.get(from.slice ?? "");
  const toBand = rules.bands.get(to.slice ?? "");

  // A slice without a band is reported once, on its own modules.
  if (fromBand === undefined || toBand === undefined) {
    return [];
  }

  if (toBand === fromBand) {
    return [
      `${to.slice} is in the same band as ${from.slice} (features are siblings)`,
    ];
  }

  return toBand > fromBand
    ? [`${to.slice} is in a higher band than ${from.slice}`]
    : [];
};

/** Why importer may not import imported (both local modules), if it may not. */
const localViolations = (rules: Rules, importer: string, imported: string) => {
  const from = placementOf(rules, importer);
  const to = placementOf(rules, imported);

  // Unplaced modules are reported once, on their own.
  if (from.kind === "unplaced" || to.kind === "unplaced") {
    return [];
  }

  if (from.primitive) {
    return to.primitive ? [] : [PRIMITIVE_ONLY];
  }

  if (to.primitive) {
    return [];
  }

  return from.kind === "root"
    ? rootViolations(importer, imported, to)
    : sliceViolations(rules, from, to);
};

/** Rules about a module itself rather than one of its imports. */
const placementViolations = (rules: Rules, m: Module) => {
  const placement = placementOf(rules, m.path);
  const violations: string[] = [];

  if (placement.kind === "unplaced") {
    violations.push(
      m.path.includes("/")
        ? `${m.path}: not inside a slice directory (platform/, records/, seal/, feature/<name>/, workflow/<name>/)`
        : `${m.path}: not a root module; move it into its slice`
    );
  }

  if (placement.slice !== undefined && !rules.bands.has(placement.slice)) {
    violations.push(
      `${m.path}: slice ${placement.slice} has no band; add layout/${placement.slice}.json`
    );
  }

  if (placement.slice !== undefined && m.exportsStar) {
    violations.push(
      `${m.path}: export * in a slice module; export selected names`
    );
  }

  for (const name of placement.slice === undefined ? [] : m.namespaceExports) {
    violations.push(
      `${m.path}: re-exports namespace ${name} in a slice module; export selected names`
    );
  }

  return violations;
};

/** One import's broken rules, as report lines. */
const importViolations = (
  rules: Rules,
  known: ReadonlySet<string>,
  m: Module,
  i: ImportRef
) => {
  if (!i.local) {
    const extras = rules.primitiveExtras.get(m.path) ?? [];

    return rules.primitives.includes(m.path) &&
      !isEffect(i.target) &&
      !extras.includes(i.target)
      ? [`${m.path} -> ${i.target}: ${PRIMITIVE_ONLY}`]
      : [];
  }

  if (!known.has(i.target)) {
    return [`${m.path} -> ${i.target}: no such module under src/`];
  }

  return localViolations(rules, m.path, i.target).map(
    (why) => `${m.path} -> ${i.target}: ${why}`
  );
};

/** One concrete cycle inside a strongly connected component: a shortest path from its first module back to it. */
const cycleThrough = (
  edges: ReadonlyMap<string, readonly string[]>,
  component: ReadonlySet<string>
) => {
  const [start = ""] = [...component].toSorted();
  const previous = new Map<string, string>();
  const queue = [start];

  for (const node of queue) {
    for (const next of edges.get(node) ?? []) {
      if (component.has(next) && !previous.has(next)) {
        previous.set(next, node);
        queue.push(next);
      }
    }

    if (previous.has(start)) {
      break;
    }
  }

  const cycle = [start];
  let node = previous.get(start);

  while (node !== undefined && node !== start) {
    cycle.unshift(node);
    node = previous.get(node);
  }

  return [start, ...cycle];
};

/** Value-import cycles, each as the modules around it (first module repeated last). Tarjan's SCCs. */
export const valueCycles = (modules: readonly Module[]) => {
  const known = new Set(modules.map((m) => m.path));

  const edges = new Map(
    modules.map((m) => [
      m.path,
      [
        ...new Set(
          m.imports.flatMap((i) =>
            i.local && !i.typeOnly && known.has(i.target) ? [i.target] : []
          )
        ),
      ],
    ])
  );

  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const components: string[][] = [];

  const connect = (node: string) => {
    index.set(node, index.size);
    low.set(node, index.get(node) ?? 0);
    stack.push(node);
    onStack.add(node);

    for (const next of edges.get(node) ?? []) {
      if (!index.has(next)) {
        connect(next);
        low.set(node, Math.min(low.get(node) ?? 0, low.get(next) ?? 0));
      } else if (onStack.has(next)) {
        low.set(node, Math.min(low.get(node) ?? 0, index.get(next) ?? 0));
      }
    }

    if (low.get(node) === index.get(node)) {
      const component: string[] = [];
      let member = stack.pop();

      while (member !== undefined) {
        onStack.delete(member);
        component.push(member);

        if (member === node) {
          break;
        }

        member = stack.pop();
      }

      components.push(component);
    }
  };

  for (const m of modules) {
    if (!index.has(m.path)) {
      connect(m.path);
    }
  }

  return components.flatMap(([first = "", ...rest]) =>
    rest.length > 0 || (edges.get(first) ?? []).includes(first)
      ? [cycleThrough(edges, new Set([first, ...rest]))]
      : []
  );
};

/** Every broken rule, one line each: `<importer> -> <imported>: <rule>` or `<module>: <rule>`. */
export const checkBoundaries = (modules: readonly Module[], rules: Rules) => {
  const known = new Set(modules.map((m) => m.path));

  const violations = modules.flatMap((m) => [
    ...placementViolations(rules, m),
    ...m.imports.flatMap((i) => importViolations(rules, known, m, i)),
  ]);

  const cycles = valueCycles(modules).map(
    (cycle) =>
      `${cycle[0]} -> ${cycle[1]}: value-import cycle ${cycle.join(" -> ")}`
  );

  return [...new Set([...violations, ...cycles])];
};

/** The local modules and bare specifiers reached from start through value imports. */
export const valueClosure = (modules: readonly Module[], start: string) => {
  const byPath = new Map(modules.map((m) => [m.path, m]));
  const reached = new Set<string>();
  const specifiers = new Set<string>();
  const queue = [start];

  for (const current of queue) {
    if (reached.has(current)) {
      continue;
    }

    reached.add(current);

    for (const i of byPath.get(current)?.imports ?? []) {
      if (i.typeOnly) {
        continue;
      }

      if (i.local) {
        queue.push(i.target);
      } else {
        specifiers.add(i.target);
      }
    }
  }

  return {
    modules: [...reached].toSorted(),
    specifiers: [...specifiers].toSorted(),
  };
};

// ---------------------------------------------------------------------------
// Layout manifests and generated block

interface Manifest {
  readonly slice: string;
  readonly band: number | undefined;
  readonly description: string;
  readonly files: ReadonlyMap<string, string>;
}

const ManifestFile = Schema.fromJsonString(
  Schema.Struct({
    band: Schema.optionalKey(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
    ),
    description: Schema.optionalKey(Schema.String),
    files: Schema.Record(
      Schema.String.check(
        Schema.isPattern(/^(?:[\w-]+\/)*[\w.-]+\.(?:[cm]?ts|tsx)\*?$/u)
      ),
      Schema.String
    ),
  })
);

const decodeManifest = Schema.decodeUnknownSync(ManifestFile);

const readManifest = (directory: string, name: string): Manifest => {
  const file = path.join(directory, name);
  const slice = name === "root.json" ? "" : name.slice(0, -5);

  const {
    band,
    description = "",
    files,
  } = decodeManifest(readFileSync(file, "utf-8"), {
    onExcessProperty: "error",
  });

  if (
    slice === ""
      ? band !== undefined
      : band === undefined || sliceOf(`${slice}/entry.ts`) !== slice
  ) {
    throw new Error(
      `${file}: expected a band on a slice manifest, not on root.json`
    );
  }

  const entries = new Map(Object.entries(files));

  if (
    slice === "" &&
    [...entries.keys()].some((module) => module.includes("/"))
  ) {
    throw new Error(`${file}: root.json can list only root modules`);
  }

  if (entries.size === 0) {
    throw new Error(`${file}: no modules listed`);
  }

  return {
    band,
    description,
    files: entries,
    slice,
  };
};

export const readLayout = (packageRoot: string) => {
  const directory = path.join(packageRoot, "layout");
  const names = globSync("**/*.json", { cwd: directory }).toSorted();

  if (!names.includes("root.json")) {
    throw new Error(`${directory}: missing root.json`);
  }

  return names
    .map((name) => readManifest(directory, name))
    .toSorted((a, b) => (a.band ?? -1) - (b.band ?? -1));
};

const modulePath = (slice: string, marked: string) =>
  path.posix.join(slice, marked.replace(/\*$/u, ""));

const rulesFrom = (layout: readonly Manifest[]): Rules => ({
  bands: new Map(
    layout.flatMap(({ band, slice }) =>
      band === undefined ? [] : [[slice, band]]
    )
  ),
  primitiveExtras: PRIMITIVE_EXTRA_SPECIFIERS,
  primitives: layout.flatMap(({ files, slice }) =>
    [...files.keys()].flatMap((marked) =>
      marked.endsWith("*") ? [modulePath(slice, marked)] : []
    )
  ),
});

export const LAYOUT = readLayout(fileURLToPath(new URL("..", import.meta.url)));
export const RULES = rulesFrom(LAYOUT);
export const SLICE_BANDS = RULES.bands;

const inventoryViolations = (
  graph: readonly Module[],
  layout: readonly Manifest[]
) => {
  const known = new Set(graph.map((module) => module.path));
  const listed = new Set<string>();
  const problems: string[] = [];

  for (const { files, slice } of layout) {
    for (const marked of files.keys()) {
      const file = modulePath(slice, marked);

      if (listed.has(file)) {
        problems.push(`${file}: listed more than once in the Layout manifests`);
      }

      listed.add(file);

      if (!known.has(file)) {
        problems.push(
          `${file}: listed in a Layout manifest but not under src/`
        );
      }
    }
  }

  return [
    ...problems,
    ...[...known].flatMap((file) =>
      listed.has(file) ? [] : [`${file}: missing from the Layout manifests`]
    ),
  ];
};

interface TreeNode {
  readonly children: Map<string, TreeNode>;
  description: string;
}

const treeNode = (): TreeNode => ({ children: new Map(), description: "" });

const insert = (
  root: TreeNode,
  segments: readonly string[],
  description: string
) => {
  let node = root;

  for (const segment of segments) {
    let child = node.children.get(segment);

    if (child === undefined) {
      child = treeNode();
      node.children.set(segment, child);
    }

    node = child;
  }

  node.description = description;
};

const treeLines = (node: TreeNode, indent: string): string[] =>
  [...node.children].flatMap(([name, child], index) => {
    const last = index === node.children.size - 1;
    const label = `${indent}${last ? "└──" : "├──"} ${name}`;

    return [
      child.description === ""
        ? label
        : `${label.padEnd(32)} ${child.description}`,
      ...treeLines(child, `${indent}${last ? "    " : "│   "}`),
    ];
  });

const LAYOUT_SECTION = /^## Layout\n[\s\S]*?(?=^## |(?![\s\S]))/gmu;

export const renderLayout = (markdown: string, layout: readonly Manifest[]) => {
  if ([...markdown.matchAll(LAYOUT_SECTION)].length !== 1) {
    throw new Error("ARCHITECTURE.md must have exactly one ## Layout section");
  }

  const root = treeNode();

  for (const { description, files, slice } of layout) {
    const segments =
      slice === "" ? [] : slice.split("/").map((name) => `${name}/`);

    insert(root, segments, description);

    for (const [marked, note] of files) {
      const parts = marked
        .split("/")
        .map((name, index, names) =>
          index === names.length - 1 ? name : `${name}/`
        );

      insert(root, [...segments, ...parts], note);
    }
  }

  return markdown.replace(LAYOUT_SECTION, () =>
    [
      "## Layout",
      "",
      "<!-- Generated by tools/layout.ts from the layout/ manifests. -->",
      "",
      "```text",
      "src/",
      ...treeLines(root, ""),
      "```",
      "",
      "`*` marks a **primitive module**. In each slice directory, the module named for the directory is its **entry**; every other unmarked module is **internal** to the slice. The layout manifests list all source modules and assign each slice its dependency band.",
      "",
      "",
    ].join("\n")
  );
};

export const checkLayout = (
  graph: readonly Module[],
  layout: readonly Manifest[],
  readMarkdown?: () => string
) => {
  const problems = [
    ...inventoryViolations(graph, layout),
    ...checkBoundaries(graph, rulesFrom(layout)),
  ];

  if (readMarkdown !== undefined) {
    const markdown = readMarkdown();

    if (renderLayout(markdown, layout) !== markdown) {
      problems.push(
        "ARCHITECTURE.md Layout is stale; run node tools/layout.ts"
      );
    }
  }

  return problems;
};

/** Share one project snapshot between all symbol-aware architecture checks in a run. */
export const withArchitectureProject = <T>(
  packageRoot: string,
  check: (project: Project) => T,
  fs?: APIOptions["fs"]
): T => {
  const config = path.join(packageRoot, "tsconfig.json");
  const api = new API(fs ? { cwd: packageRoot, fs } : { cwd: packageRoot });

  try {
    using snapshot = api.updateSnapshot({ openProjects: [config] });
    const project = snapshot.getProject(config);

    if (project === undefined) {
      throw new Error(`TypeScript project not found: ${config}`);
    }

    return check(project);
  } finally {
    api.close();
  }
};

const HOST_DEFAULTS = new Set(["index.ts", "tui.ts", "gui.ts"]);

interface BoundaryExposure {
  readonly module: string;
  readonly source: SourceFile;
  readonly exported: TsSymbol;
}

interface BoundarySymbol {
  readonly exposures: BoundaryExposure[];
  readonly symbol: TsSymbol;
}

const unalias = ({ checker }: Project, symbol: TsSymbol) =>
  symbol.flags === SymbolFlags.Alias
    ? checker.getAliasedSymbol(symbol)
    : symbol;

const exportSpecifierSource = (project: Project, site: Node) => {
  if (!ast.isExportSpecifier(site)) {
    return;
  }

  const declaration = site.parent?.parent;

  if (
    declaration &&
    ast.isExportDeclaration(declaration) &&
    declaration.moduleSpecifier
  ) {
    return declaration.moduleSpecifier;
  }

  const binding = project.checker
    .getExportSpecifierLocalTargetSymbol(site)
    ?.declarations[0]?.resolve(project);

  const clause =
    binding && ast.isImportSpecifier(binding)
      ? binding.parent?.parent
      : binding;

  const imported = clause?.parent;

  return imported && ast.isImportDeclaration(imported)
    ? imported.moduleSpecifier
    : undefined;
};

const exportSite = (
  project: Project,
  srcRoot: string,
  source: SourceFile,
  exported: TsSymbol,
  symbol: TsSymbol,
  seen: ReadonlySet<string> = new Set()
): Node | undefined => {
  if (seen.has(source.fileName)) {
    return;
  }

  const { checker } = project;

  const localDeclaration = (candidate: TsSymbol) =>
    candidate.declarations
      .map((handle) => handle.resolve(project))
      .find((node) => node?.getSourceFile().fileName === source.fileName);

  const site = localDeclaration(exported);

  if (site && !ast.isExportSpecifier(site)) {
    return site;
  }

  const follow = (specifier: Node, exposedAt: Node) => {
    const target = checker.getSymbolAtLocation(specifier);

    const member =
      target && checker.getMemberInModuleExports(target, exported.name);

    // Follow the public name, not just the alias target's identity.
    if (!target || !member || unalias(project, member).id !== symbol.id) {
      return;
    }

    const file = target.declarations[0]?.resolve(project);

    return file &&
      ast.isSourceFile(file) &&
      file.fileName.startsWith(`${srcRoot}${path.sep}`)
      ? exportSite(
          project,
          srcRoot,
          file,
          member,
          symbol,
          new Set([...seen, source.fileName])
        )
      : exposedAt;
  };

  if (site) {
    const specifier = exportSpecifierSource(project, site);

    if (specifier) {
      return follow(specifier, site) ?? site;
    }

    return symbol.name === exported.name
      ? (localDeclaration(symbol) ?? site)
      : site;
  }

  for (const statement of source.statements) {
    if (
      ast.isExportDeclaration(statement) &&
      !statement.exportClause &&
      statement.moduleSpecifier
    ) {
      const origin = follow(statement.moduleSpecifier, statement);

      if (origin) {
        return origin;
      }
    }
  }
};

/** One G8 observation per distinct colliding symbol; `file` is package-relative for the ownership ratchet. */
export const boundaryExportObservations = (
  project: Project,
  srcRoot: string,
  modules: readonly Module[],
  rules: Rules
) => {
  const { checker, program } = project;
  const exportsByName = new Map<string, Map<number, BoundarySymbol>>();

  for (const { path: module } of modules) {
    const { kind, primitive } = placementOf(rules, module);

    if (!primitive && kind !== "entry" && kind !== "root") {
      continue;
    }

    const file = program.getSourceFile(path.resolve(srcRoot, module));

    if (file === undefined) {
      throw new Error(`G8: ${module} is not in the TypeScript project`);
    }

    const fileSymbol = checker.getSymbolAtLocation(file);

    for (const exported of fileSymbol
      ? checker.getExportsOfModule(fileSymbol)
      : []) {
      const { name } = exported;

      if (
        name === "make" ||
        name === "layer" ||
        (name === "default" && HOST_DEFAULTS.has(module))
      ) {
        continue;
      }

      const symbol = unalias(project, exported);

      if (checker.isUnknownSymbol(symbol)) {
        throw new Error(`G8: ${module} exports an unresolved ${name}`);
      }

      const symbols =
        exportsByName.get(name) ?? new Map<number, BoundarySymbol>();

      const existing = symbols.get(symbol.id);

      exportsByName.set(name, symbols);

      const exposure = { exported, module, source: file };

      if (existing === undefined) {
        symbols.set(symbol.id, { exposures: [exposure], symbol });
      } else {
        existing.exposures.push(exposure);
      }
    }
  }

  return [...exportsByName.keys()].toSorted().flatMap((name) => {
    const symbols = exportsByName.get(name);

    if (symbols === undefined || symbols.size < 2) {
      return [];
    }

    return [...symbols.values()].map(({ exposures, symbol }) => {
      const sorted = exposures.toSorted((a, b) =>
        a.module.localeCompare(b.module)
      );

      const sites = sorted.flatMap(
        ({ source, exported }) =>
          exportSite(project, srcRoot, source, exported, symbol) ?? []
      );

      // Prefer the declaring module when it also exposes this name.
      const declaringFiles = new Set(
        symbol.declarations.map(
          (handle) => handle.resolve(project)?.getSourceFile().fileName
        )
      );

      const site =
        sites.find((node) =>
          declaringFiles.has(node.getSourceFile().fileName)
        ) ?? sites[0];

      if (!site) {
        throw new Error(
          `G8: could not locate ${name} export in ${sorted.map(({ module }) => module).join(", ")}`
        );
      }

      return {
        boundaries: sorted.map(({ module }) => module),
        file: `src/${path.relative(srcRoot, site.getSourceFile().fileName)}`,
        gate: "G8" as const,
        name,
        site,
      };
    });
  });
};
