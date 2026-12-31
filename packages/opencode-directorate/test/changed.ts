// Shared change detection for the package tests and mutation controls.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { Predicate } from "effect";

import { inheritSync, probeSync, runSync } from "./process.ts";

export const packageRoot = path.resolve(import.meta.dirname, "..");

/** The per-test timeout every `bun test` run of this package uses. */
export const TEST_TIMEOUT_MS = 60_000;

const git = (cwd: string, ...args: string[]) =>
  runSync(["git", ...args], { cwd });

/** Compare with the configured upstream, or the remote default branch for unpublished work. */
export const defaultRef = (cwd = packageRoot) => {
  for (const target of [
    "@{upstream}",
    "refs/remotes/origin/HEAD",
    "refs/remotes/origin/main",
    "refs/heads/main",
  ]) {
    const { exitCode, stdout } = probeSync(
      ["git", "merge-base", "HEAD", target],
      {
        cwd,
      }
    );

    if (exitCode === 0) {
      return stdout.trim();
    }
  }

  throw new Error(
    "No upstream or default branch merge base found; pass a Git ref explicitly"
  );
};

const toPosix = (file: string) => file.replaceAll("\\", "/");

/** Package-relative paths (including ../ paths), covering commits, the index, worktree and untracked files. */
export const changedFiles = (ref: string, cwd = packageRoot) => {
  const root = git(cwd, "rev-parse", "--show-toplevel").replace(/\r?\n$/u, "");
  const prefix = git(cwd, "rev-parse", "--show-prefix").trimEnd();

  const commit = git(
    cwd,
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${ref}^{commit}`
  ).trim();

  const names = [
    git(root, "diff", "--name-only", "-z", "--no-renames", commit, "--"),
    git(
      root,
      "diff",
      "--cached",
      "--name-only",
      "-z",
      "--no-renames",
      commit,
      "--"
    ),
    git(root, "ls-files", "--others", "--exclude-standard", "-z"),
  ].flatMap((output) => output.split("\0").filter(Boolean));

  return new Set(names.map((name) => path.posix.relative(prefix, name)));
};

const SOURCE_FILE = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/u;

const HARNESS = "test/harness.ts";

const isFile = (file: string) =>
  statSync(path.join(packageRoot, file), { throwIfNoEntry: false })?.isFile() ??
  false;

const textOf = (file: string) =>
  readFileSync(path.join(packageRoot, file), "utf-8");

// The graph describes a single checkout snapshot. Classify changed paths on
// the live filesystem separately, so a removed input still forces a full run.
const memoizeByFile = <A>(read: (file: string) => A) => {
  const cache = new Map<string, A>();

  return (file: string) => {
    const cached = cache.get(file);

    if (cached !== undefined) {
      return cached;
    }

    const value = read(file);
    cache.set(file, value);

    return value;
  };
};

const selfImport = /^@rc312\/opencode-directorate(?:\/|$)/u;

const fileCandidates = (target: string) => {
  const stat = statSync(path.join(packageRoot, target), {
    throwIfNoEntry: false,
  });

  if (stat?.isFile() === true) {
    return [target];
  }

  const extensions = [
    ".ts",
    ".tsx",
    ".mts",
    ".cts",
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
  ];

  const stems =
    stat?.isDirectory() === true
      ? [target, path.posix.join(target, "index")]
      : [target];

  return stems
    .flatMap((stem) => extensions.map((extension) => `${stem}${extension}`))
    .filter(isFile);
};

const resolveImport = (file: string, specifier: string) => {
  if (specifier.startsWith("#") || selfImport.test(specifier)) {
    try {
      // Bun reads the actual package imports/exports map, including exact
      // mappings, wildcard precedence and conditional targets.
      return [
        toPosix(
          path.relative(packageRoot, Bun.resolveSync(specifier, packageRoot))
        ),
      ];
    } catch {
      return [];
    }
  }

  return fileCandidates(path.posix.join(path.posix.dirname(file), specifier));
};

interface Token {
  readonly kind: "code" | "string" | "template" | "template-prefix" | "opaque";
  readonly text: string;
  readonly lineBreakBefore: boolean;
}

const SOURCE_TOKEN =
  /(?<trivia>\s+|\/\/[^\r\n\u2028\u2029]*|\/\*[\s\S]*?(?:\*\/|$))|(?<quoted>"(?:\\(?:\r\n|[\s\S])|[^"\\\r\n])*"|'(?:\\(?:\r\n|[\s\S])|[^'\\\r\n])*')|[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*|[\s\S]/uy;

const TEMPLATE_TEXT = /(?:\\(?:\r\n|[\s\S])|[^\\`$]|\$(?!\{))*/uy;

const REGEXP_LITERAL =
  /\/(?:\\[^\r\n]|\[(?:\\[^\r\n]|[^\]\\\r\n])*\]|[^/\\[\r\n])+\/[$\p{ID_Continue}]*/uy;

const REGEXP_PRECEDERS = new Set([
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "=",
  "!",
  "?",
  "&",
  "|",
  "~",
  "case",
  "return",
  "throw",
  "typeof",
  "void",
  "yield",
]);

const tokenize = (source: string) => {
  // Keep interpolation expressions separate so their tokens never join the
  // surrounding template text or the tokens at the template's call site.
  const expressions: Token[][] = [];
  let offset = source.startsWith("#!") ? source.indexOf("\n") : 0;

  const code = (interpolation = false) => {
    const tokens: Token[] = [];
    let braces = 0;
    let lineBreakBefore = false;

    while (offset >= 0 && offset < source.length) {
      SOURCE_TOKEN.lastIndex = offset;
      const match = SOURCE_TOKEN.exec(source);

      if (match === null) {
        break;
      }

      const [text] = match;
      offset = SOURCE_TOKEN.lastIndex;

      if (match.groups?.["trivia"] !== undefined) {
        lineBreakBefore ||= /[\r\n\u2028\u2029]/u.test(text);
        continue;
      }

      if (interpolation && text === "}" && braces === 0) {
        break;
      }

      if (text === "`") {
        const template = readTemplate();
        tokens.push({ ...template, lineBreakBefore });
      } else if (Predicate.isString(match.groups?.["quoted"])) {
        tokens.push({
          kind: "string",
          text: text.slice(1, -1),
          lineBreakBefore,
        });
      } else {
        const previous = tokens.at(-1);

        const canStartRegexp =
          previous === undefined ||
          (previous.kind === "code" && REGEXP_PRECEDERS.has(previous.text));

        REGEXP_LITERAL.lastIndex = offset - 1;

        if (text === "/" && canStartRegexp && REGEXP_LITERAL.test(source)) {
          offset = REGEXP_LITERAL.lastIndex;
          tokens.push({ kind: "opaque", text: "", lineBreakBefore });
        } else {
          braces += Number(text === "{") - Number(text === "}");
          tokens.push({ kind: "code", text, lineBreakBefore });
        }
      }

      lineBreakBefore = false;
    }

    return tokens;
  };

  const readTemplate = (): Pick<Token, "kind" | "text"> => {
    let prefix: string | undefined;

    while (offset < source.length) {
      TEMPLATE_TEXT.lastIndex = offset;
      const [text = ""] = TEMPLATE_TEXT.exec(source) ?? [];
      offset = TEMPLATE_TEXT.lastIndex;

      if (source.startsWith("${", offset)) {
        prefix ??= text;
        offset += 2;
        expressions.push(code(true));
      } else {
        offset += 1;

        return prefix === undefined
          ? { kind: "template", text }
          : { kind: "template-prefix", text: prefix };
      }
    }

    return { kind: "opaque", text: "" };
  };

  const tokens = code();

  return { tokens, expressions };
};

const ESCAPED_CHARACTERS = new Map([
  ["0", "\0"],
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ["v", "\v"],
  ["\n", ""],
  ["\r", ""],
  ["\r\n", ""],
  ["\u2028", ""],
  ["\u2029", ""],
]);

const literalText = (token: Token) =>
  token.text.replaceAll(
    /\\(?:u\{(?<point>[\da-fA-F]+)\}|u(?<unicode>[\da-fA-F]{4})|x(?<byte>[\da-fA-F]{2})|(?<character>\r\n|[\s\S]))/gu,
    (
      _,
      point: string | undefined,
      unicode: string | undefined,
      byte: string | undefined,
      character: string | undefined
    ) => {
      if (character !== undefined) {
        return ESCAPED_CHARACTERS.get(character) ?? character;
      }

      const value = Number.parseInt(point ?? unicode ?? byte ?? "", 16);

      return value <= 0x10_ff_ff ? String.fromCodePoint(value) : "\uFFFD";
    }
  );

const codeAt = (tokens: readonly Token[], index: number, ...words: string[]) =>
  words.every((word, offset) => {
    const token = tokens[index + offset];

    return token?.kind === "code" && token.text === word;
  });

const literalAt = (
  tokens: readonly Token[],
  index: number,
  templates = false
) => {
  const token = tokens[index];

  return token?.kind === "string" || (templates && token?.kind === "template")
    ? literalText(token)
    : undefined;
};

const callArgumentEndsAt = (tokens: readonly Token[], index: number) =>
  codeAt(tokens, index, ")") || codeAt(tokens, index, ",");

const dynamicImport = (
  tokens: readonly Token[],
  index: number
): string | undefined => {
  const token = tokens[index];

  if (!callArgumentEndsAt(tokens, index + 1)) {
    return undefined;
  }

  if (token?.kind === "template-prefix") {
    const prefix = literalText(token);

    // Only interpolation in the query or fragment leaves a known file path.
    return /[?#]/u.test(prefix.slice(1)) ? prefix : undefined;
  }

  return literalAt(tokens, index, true);
};

const declaration = (
  tokens: readonly Token[],
  start: number,
  importing: boolean
): { specifier: string | undefined; registersTests: boolean } | undefined => {
  let index = start + 1;

  const typeOnly =
    codeAt(tokens, index, "type") &&
    !codeAt(tokens, index + 1, "from") &&
    !codeAt(tokens, index + 1, ",");

  index += Number(typeOnly);

  if (importing && !codeAt(tokens, index, "{") && !codeAt(tokens, index, "*")) {
    // Default binding, optionally followed by named or namespace bindings.
    index += codeAt(tokens, index + 1, ",") ? 2 : 1;
  }

  let registersTests = false;

  if (codeAt(tokens, index, "{")) {
    const closing = tokens.findIndex(
      (token, position) =>
        position > index && token.kind === "code" && token.text === "}"
    );

    if (closing === -1) {
      return undefined;
    }

    registersTests =
      !typeOnly &&
      tokens
        .slice(index + 1, closing)
        .some(
          (token, offset) =>
            (offset === 0 || codeAt(tokens, index + offset, ",")) &&
            ["test", "it", "describe"].includes(
              token.kind === "string" ? literalText(token) : token.text
            )
        );
    index = closing + 1;
  } else if (codeAt(tokens, index, "*")) {
    index += codeAt(tokens, index + 1, "as") ? 3 : 1;
  }

  if (codeAt(tokens, index, "from")) {
    return { specifier: literalAt(tokens, index + 1), registersTests };
  }

  return undefined;
};

const sideEffectImports = (file: string, tokens: readonly Token[]) => {
  const imports: string[] = [];

  for (let index = 0; index < tokens.length;) {
    const specifier = literalAt(tokens, index + 1);

    if (
      !codeAt(tokens, index, "import") ||
      !(specifier?.startsWith("./") === true)
    ) {
      return [];
    }

    const candidates = resolveImport(file, specifier);
    const [target] = candidates;
    index += 2;

    if (target === undefined || candidates.length !== 1) {
      return [];
    }

    if (codeAt(tokens, index, ";")) {
      index += 1;
    } else if (tokens[index]?.lineBreakBefore === false) {
      return [];
    }

    imports.push(target);
  }

  return imports;
};

const importAt = (tokens: readonly Token[], index: number) => {
  if (codeAt(tokens, index + 1, "(")) {
    return {
      specifier: dynamicImport(tokens, index + 2),
      registersTests: false,
    };
  }

  if (codeAt(tokens, index + 1, ".", "meta", ".", "resolve", "(")) {
    const specifier = callArgumentEndsAt(tokens, index + 7)
      ? literalAt(tokens, index + 6, true)
      : undefined;

    return { specifier, registersTests: false };
  }

  const sideEffect = literalAt(tokens, index + 1);

  return sideEffect === undefined
    ? declaration(tokens, index, true)
    : { specifier: sideEffect, registersTests: false };
};

const runtimeImportsScanner = new Bun.Transpiler({ loader: "ts" });

/** Membership follows eager value imports, unlike the change dependency graph. */
export const runtimeTestSource = (file: string) => {
  const source =
    statSync(file, { throwIfNoEntry: false })?.isFile() === true
      ? readFileSync(file, "utf-8")
      : "";

  const imports = runtimeImportsScanner
    .scanImports(source)
    .values()
    .filter(
      ({ kind, path: specifier }) =>
        kind === "import-statement" && /^\.\.?\//u.test(specifier)
    )
    .map(({ path: specifier }) => specifier)
    .toArray();

  const { tokens } = tokenize(source);

  const registersTests = tokens.some((token, index) => {
    if (
      token.kind !== "code" ||
      token.text !== "import" ||
      codeAt(tokens, index - 1, ".")
    ) {
      return false;
    }

    const binding = importAt(tokens, index);

    return binding?.specifier === "bun:test" && binding.registersTests;
  });

  return { imports, registersTests };
};

const fileUrlAt = (
  tokens: readonly Token[],
  index: number
): string | undefined => {
  if (
    codeAt(tokens, index + 1, "URL", "(") &&
    codeAt(tokens, index + 4, ",", "import", ".", "meta", ".", "url") &&
    (codeAt(tokens, index + 10, ")") || codeAt(tokens, index + 10, ",", ")"))
  ) {
    return literalAt(tokens, index + 3, true);
  }

  return undefined;
};

const sourceOf = memoizeByFile((file) => {
  const filename = file.endsWith(".txt") ? file.slice(0, -4) : file;

  // These inputs are copied into package or release fixtures. Their imports
  // resolve against the package under test rather than this checkout.
  if (
    file.startsWith("test/package-fixtures/") ||
    (file.startsWith("test/wire/") && file.endsWith(".txt")) ||
    !SOURCE_FILE.test(filename) ||
    !isFile(file)
  ) {
    return {
      targets: [],
      issues: [],
      wrapperImports: [],
      registersTests: false,
    };
  }

  const { tokens, expressions } = tokenize(textOf(file));
  const targets = new Set<string>();
  const issues = new Set<string>();
  let registersTests = false;

  const addImport = (specifier: string | undefined) => {
    if (
      specifier !== undefined &&
      (/^\.\.?\//u.test(specifier) ||
        specifier.startsWith("#") ||
        selfImport.test(specifier))
    ) {
      const [pathname = specifier] = specifier.split(/(?!^)[?#]/u, 1);
      const candidates = [...new Set(resolveImport(file, pathname))];
      const [target] = candidates;

      if (target === undefined) {
        issues.add(
          `unresolved local import ${JSON.stringify(specifier)} in ${file}`
        );
      } else if (candidates.length > 1) {
        issues.add(
          `ambiguous local import ${JSON.stringify(specifier)} in ${file}: ${candidates.toSorted().join(", ")}`
        );
      } else {
        targets.add(target);
      }
    }
  };

  const addFileUrl = (specifier: string | undefined) => {
    if (
      specifier !== undefined &&
      !path.isAbsolute(specifier) &&
      !specifier.includes(":")
    ) {
      const target = path.posix.join(path.posix.dirname(file), specifier);

      // A shared helper loads the GUI bundle only for its GUI callers.
      if (!target.startsWith("dist/") && isFile(target)) {
        targets.add(target);
      }
    }
  };

  for (const stream of [tokens, ...expressions]) {
    for (const [index, token] of stream.entries()) {
      if (
        token.kind !== "code" ||
        (codeAt(stream, index - 1, ".") &&
          !codeAt(stream, index - 3, ".", ".", "."))
      ) {
        continue;
      }

      if (token.text === "import") {
        const binding = importAt(stream, index);
        addImport(binding?.specifier);
        registersTests ||=
          binding?.specifier === "bun:test" && binding.registersTests;
      } else if (token.text === "export") {
        addImport(declaration(stream, index, false)?.specifier);
      } else if (token.text === "new") {
        addFileUrl(fileUrlAt(stream, index));
      }
    }
  }

  return {
    targets: [...targets],
    issues: [...issues],
    wrapperImports: sideEffectImports(file, tokens),
    registersTests,
  };
});

const importsOf = (file: string) => sourceOf(file).targets;

const traverse = (
  file: string,
  imports: (name: string) => readonly string[]
) => {
  const seen = new Set<string>();
  const pending = [file];

  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (!seen.has(next)) {
      seen.add(next);
      pending.push(...imports(next));
    }
  }

  return seen;
};

/** Every file reached through imports and literal file URLs, including the starting file. */
export const reachedFrom = memoizeByFile((file): ReadonlySet<string> =>
  traverse(file, importsOf)
);

const packageContract = "test/package-contract.test.ts";
const restartUpgrade = "test/restart-upgrade.test.ts";
const contracts = "test/contracts.test.ts";
const wire = "test/wire-compatibility.test.ts";
const inventory = "test/machines-inventory.test.ts";
const codecInventory = "test/arbitraries-inventory.test.ts";
const architecturePolicy = "test/architecture-policy.test.ts";

const compilerChecks = new Map([
  [inventory, "machine inventory"],
  [codecInventory, "codec inventory"],
  ["test/architecture-graph.test.ts", "architecture graph"],
  [architecturePolicy, "architecture type policy"],
]);

const releaseChecks = new Map([
  [wire, "cross-release wire"],
  [restartUpgrade, "restart upgrade"],
]);

export const deferredTests = new Map([...compilerChecks, ...releaseChecks]);

/** Copy-pasteable commands for the affected checks omitted by the selector. */
export const deferredCheckHints = (deferred: readonly string[]) =>
  (
    [
      ["compatibility", releaseChecks],
      ["policy", compilerChecks],
    ] as const
  ).flatMap(([suite, checks]) => {
    const affected = [...checks.values()].filter((label) =>
      deferred.includes(label)
    );

    return affected.length === 0
      ? []
      : [
          `  ${suite} (${affected.join(", ")}): bun run --cwd packages/opencode-directorate test/run.ts --suite ${suite}`,
        ];
  });

// Catalog guards run this file with individual title filters in mutation controls.
export const controlOnlyTests = new Set([
  "test/controls/fixtures/boundaries.test.ts",
]);

const pluginSettings = "test/plugin-settings.test.ts";
const guiEntry = "src/gui.ts";

const guiTests = [
  packageContract,
  pluginSettings,
  "test/plugin-lifecycle/settings-standby.test.ts",
];

// Runtime consumers whose paths cannot be inferred from their imports or literal file URLs.
const runtimeConsumers = {
  "ARCHITECTURE.md": [inventory, architecturePolicy],
  "agents/": [
    "src/agents/registration.ts",
    "test/plugin-review/children.test.ts",
    packageContract,
  ],
  "dist/": guiTests,
  "gui/": guiTests,
  "skills/": ["src/agents/registration.ts", packageContract],
  "src/AGENTS.md": [inventory],
  "test/machines/fixtures/": [inventory],
  "test/overlap/restart.ts": [restartUpgrade],
  "test/package-fixtures/": [packageContract],
  "test/records-claim-probe.ts": ["test/plugin-core/chaos.test.ts"],
  "test/stored/": [contracts, wire],
  "test/stored/ledger.json": [restartUpgrade],
  "test/stored/seal.json": [restartUpgrade],
  "test/wire/": [wire],
  "vite.config.ts": guiTests,
};

const runtimeImports = new Map<string, readonly string[]>([
  [wire, ["test/wire/worker.ts"]],
  [restartUpgrade, ["test/wire/worker.ts"]],
  [packageContract, ["src/index.ts", guiEntry, "src/rpc.ts", "src/tui.ts"]],
  [pluginSettings, [guiEntry]],
]);

const consumersOf = (file: string) =>
  file === "test/stored/surface.json"
    ? ["test/surface.test.ts"]
    : Object.entries(runtimeConsumers).flatMap(([input, consumers]) =>
        (input.endsWith("/") ? file.startsWith(input) : file === input)
          ? consumers
          : []
      );

interface TestEntry {
  readonly file: string;
  readonly reach: ReadonlySet<string>;
}

const dependencies = memoizeByFile((file) => {
  const runtimeImportsItems = runtimeImports.get(file) ?? [];

  return [...importsOf(file), ...runtimeImportsItems];
});

const testEntry = memoizeByFile((file): TestEntry => ({
  file,
  reach: traverse(file, dependencies),
}));

/** Only split import-only wrappers whose children register tests and import any wrapper setup themselves. */
const wrapperChildren = memoizeByFile((file): readonly TestEntry[] => {
  const { wrapperImports: imports } = sourceOf(file);

  const children = imports
    .values()
    .filter((imported) => imported !== HARNESS)
    .map(testEntry)
    .toArray();

  if (
    children.some(
      ({ file: child, reach }) =>
        !child.startsWith(`${file.slice(0, -".test.ts".length)}/`) ||
        !sourceOf(child).registersTests ||
        (imports.includes(HARNESS) && !reach.has(HARNESS))
    )
  ) {
    return [];
  }

  return children;
});

export const splitTestWrapper = (file: string) =>
  wrapperChildren(file).map((child) => child.file);

let cachedRoots: readonly TestEntry[] | undefined;

/** Package runner roots. Nested package tests are reached through wrappers. */
export const packageTestFiles = (directory = packageRoot) =>
  readdirSync(path.join(directory, "test"), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
    .map((entry) => `test/${entry.name}`)
    .toSorted();

const entries = () => {
  if (cachedRoots !== undefined) {
    return cachedRoots;
  }

  const tests = readdirSync(path.join(packageRoot, "test"), {
    encoding: "utf-8",
    recursive: true,
  })
    .map((name) => toPosix(name))
    .filter(
      (name) =>
        name.endsWith(".test.ts") && isFile(path.posix.join("test", name))
    )
    .toSorted()
    .map((name) => path.posix.join("test", name));

  const topLevel = packageTestFiles().map(testEntry);

  // The tools runner also owns standalone nested tests such as the CI and controls harnesses.
  cachedRoots = [
    ...topLevel,
    ...tests
      .values()
      .filter(
        (file) =>
          path.posix.dirname(file) !== "test" &&
          !topLevel.some(({ reach }) => reach.has(file))
      )
      .map(testEntry),
  ];

  return cachedRoots;
};

const dependencyIssue = (roots: readonly TestEntry[]) => {
  const issues = [...new Set(roots.flatMap(({ reach }) => [...reach]))]
    .flatMap((file) => sourceOf(file).issues)
    .toSorted();

  return issues.length === 0 ? undefined : issues.join("; ");
};

const broadChange = (file: string): string | undefined => {
  if (!isFile(file)) {
    return `deleted or missing input: ${file}`;
  }

  if (
    file.startsWith("../") ||
    file === "package.json" ||
    file === "bun.lock" ||
    /^(?:bunfig\.toml|tsconfig[^/]*\.json)$/u.test(file) ||
    /^test\/(?:changed\.ts|run\.ts|bun-harness-preload\.mjs|ci\/git-path\.ts)$/u.test(
      file
    )
  ) {
    return `shared input: ${file}`;
  }

  return undefined;
};

// Markdown beside the code is documentation; the agents and skills directories
// and test fixtures used as payloads still have runtime consumers.
const docsOnly = (file: string) =>
  /^(?:\.\.\/\.\.\/)?[^/]+\.md$/iu.test(file) ||
  file === "src/AGENTS.md" ||
  /^test\/(?:README|PROPERTIES)\.md$/u.test(file);

/** Controls cannot narrow a non-imported runtime input to individual mutation guards. */
export const controlsFallback = (
  changed: ReadonlySet<string>
): string | undefined => {
  const roots = entries();

  for (const file of changed) {
    if (docsOnly(file)) {
      continue;
    }

    const reason = broadChange(file);

    if (reason !== undefined) {
      return reason;
    }

    const issue = dependencyIssue(roots);

    if (issue !== undefined) {
      return issue;
    }

    if (
      consumersOf(file).length > 0 ||
      (!SOURCE_FILE.test(file) && roots.some(({ reach }) => reach.has(file))) ||
      file.startsWith("test/controls/")
    ) {
      return `runtime or control input: ${file}`;
    }

    if (!roots.some(({ reach }) => reach.has(file))) {
      return `unknown input: ${file}`;
    }
  }

  return undefined;
};

export const selectTests = (changed: ReadonlySet<string>, complete = false) => {
  const roots = entries().filter(({ file }) => !controlOnlyTests.has(file));
  const hits = new Set<string>();
  const deferred = new Set<string>();

  const include = (file: string) => {
    const label = deferredTests.get(file);

    if (!complete && label !== undefined) {
      deferred.add(label);

      return false;
    }

    return true;
  };

  const full = (reason: string) => {
    const tests = roots.map(({ file }) => file).filter(include);

    return { deferred: [...deferred].toSorted(), reason, tests };
  };

  const issue = changed.size === 0 ? undefined : dependencyIssue(roots);

  for (const file of changed) {
    if (docsOnly(file)) {
      for (const consumer of consumersOf(file)) {
        hits.add(consumer);
      }

      continue;
    }

    const reason = broadChange(file);

    if (reason !== undefined) {
      return full(reason);
    }

    if (issue !== undefined) {
      return full(issue);
    }

    const consumers = consumersOf(file);

    if (
      ![file, ...consumers].some((input) =>
        roots.some(({ reach }) => reach.has(input))
      )
    ) {
      return full(`unknown input: ${file}`);
    }

    hits.add(file);

    for (const consumer of consumers) {
      hits.add(consumer);
    }
  }

  const reached = ({ reach }: TestEntry) =>
    [...hits].some((file) => reach.has(file));

  // A source edit could add the very boundary these compiler checks scan for.
  // Their whole-program checks belong to the complete lane, regardless of
  // whether the changed file was in the previous static import graph.
  const sourceChanged = [...hits].some((file) => file.startsWith("src/"));

  const tests = roots.flatMap((root) => {
    const sourcePolicy = sourceChanged && compilerChecks.has(root.file);

    if ((!sourcePolicy && !reached(root)) || !include(root.file)) {
      return [];
    }

    const children = wrapperChildren(root.file);
    const selected = children.filter(reached);

    // Keep the normal shard when there is no benefit to splitting it.
    return hits.has(root.file) ||
      selected.length === 0 ||
      selected.length === children.length
      ? [root.file]
      : selected.map(({ file }) => file);
  });

  return {
    deferred: [...deferred].toSorted(),
    reason: undefined,
    tests: [...new Set(tests)].toSorted(),
  };
};

export const needsGuiBuild = (
  changed: ReadonlySet<string>,
  tests: readonly string[]
) =>
  tests.some((test) => guiTests.some((file) => reachedFrom(test).has(file))) ||
  [...reachedFrom(guiEntry)].some((file) => changed.has(file));

export const selectChanged = (ref: string) => selectTests(changedFiles(ref));

if (import.meta.main) {
  const args = process.argv.slice(2);
  const ref = args.find((arg) => !arg.startsWith("--")) ?? defaultRef();

  const changed = changedFiles(ref);
  const complete = args.includes("--all");
  const { deferred, reason, tests } = selectTests(changed, complete);

  const fallback = complete ? "complete" : "fast";

  process.stderr.write(
    `${tests.length} test file(s) selected since ${ref}${reason === undefined ? "" : `; ${fallback} changed-test fallback (${reason})`}\n`
  );

  const hints = deferredCheckHints(deferred);

  if (hints.length > 0) {
    process.stderr.write(
      `Deferred package checks (run from the repository root, or include affected checks with --all):\n${hints.join("\n")}\n`
    );
  }

  process.stderr.write(
    "Separate checks: repository tools tests, mutation controls, release qualification, and stress.\n"
  );

  if (!args.includes("--run")) {
    process.stdout.write(tests.map((test) => `${test}\n`).join(""));
  } else if (tests.length > 0) {
    const run = (...childArgs: string[]) =>
      inheritSync([process.execPath, ...childArgs], {
        cwd: packageRoot,
      });

    const build = needsGuiBuild(changed, tests) ? run("run", "build") : 0;
    process.exitCode =
      build === 0 ? run("test/run.ts", "--selected", ...tests) : build;
  }
}
