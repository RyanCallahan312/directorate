// Shared change detection for the package tests and mutation controls.
import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const packageRoot = fileURLToPath(new URL("..", import.meta.url));

/** The per-test timeout every `bun test` run of this package uses. */
export const TEST_TIMEOUT_MS = 60_000;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf-8" });

/** Compare with the integration branch, not with the release used by compatibility tests. */
export const defaultRef = (cwd = packageRoot) => {
  for (const target of [
    "refs/remotes/origin/sem/integration",
    "refs/heads/sem/integration",
    "refs/remotes/origin/main",
    "refs/heads/main",
  ]) {
    const { status, stdout } = spawnSync(
      "git",
      ["merge-base", "HEAD", target],
      {
        cwd,
        encoding: "utf-8",
      }
    );

    if (status === 0) {
      return stdout.trim();
    }
  }

  throw new Error("No integration merge base found; pass a Git ref explicitly");
};

/** Package-relative paths (including ../ paths), covering commits, the index, worktree and untracked files. */
export const changedFiles = (ref: string, cwd = packageRoot) => {
  const root = git(cwd, "rev-parse", "--show-toplevel").replace(/\n$/u, "");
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

  return new Set(names.map((name) => path.relative(prefix, name)));
};

const SPECIFIER =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\bimport\.meta\.resolve\s*\(\s*)["'](?<specifier>\.{1,2}\/[^"']+|@rc312\/opencode-directorate)["']/gu;

// A query on a computed import loads a new copy of the same source file.
const QUERIED_IMPORT =
  /\bimport\s*\(\s*`(?<specifier>\.{1,2}\/[^`$?#]+)[?#][^`]*`/gu;

const FILE_URL =
  /\bnew URL\(\s*["'](?<specifier>[^"']+)["']\s*,\s*import\.meta\.url\s*,?\s*\)/gu;

const SOURCE_FILE = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/u;

const SIDE_EFFECT_IMPORT = /^\s*import ["'](?<specifier>\.\/[^"']+)["'];/u;

const BUN_TEST_IMPORT =
  /\bimport\s*\{[^}]*\b(?:test|it|describe)\b[^}]*\}\s*from\s*["']bun:test["']/u;

const HARNESS = "test/harness.ts";

const isFile = (file: string) =>
  statSync(path.join(packageRoot, file), { throwIfNoEntry: false })?.isFile() ??
  false;

const textOf = (file: string) =>
  readFileSync(path.join(packageRoot, file), "utf-8");

const resolveImport = (file: string, specifier: string) => {
  if (specifier === "@rc312/opencode-directorate") {
    return "src/index.ts";
  }

  const target = path.normalize(path.join(path.dirname(file), specifier));

  return [
    target,
    `${target}.ts`,
    `${target}.tsx`,
    `${target}.js`,
    `${target}.jsx`,
    path.join(target, "index.ts"),
  ].find(isFile);
};

const importsOf = (file: string) => {
  if (
    !/\.(?:[cm]?ts|tsx|[cm]?js|jsx)(?:\.txt)?$/u.test(file) ||
    !isFile(file)
  ) {
    return [];
  }

  const text = textOf(file);

  const imports = [
    ...text.matchAll(SPECIFIER),
    ...text.matchAll(QUERIED_IMPORT),
  ];

  const targets = imports.flatMap(({ groups }) => {
    const target = resolveImport(file, groups?.specifier ?? "");

    return target === undefined ? [] : [target];
  });

  for (const { groups } of text.matchAll(FILE_URL)) {
    const specifier = groups?.specifier ?? "";

    if (!path.isAbsolute(specifier) && !specifier.includes(":")) {
      const target = path.join(path.dirname(file), specifier);

      // A shared helper loads the GUI bundle only for its GUI callers.
      if (!target.startsWith("dist/") && isFile(target)) {
        targets.push(target);
      }
    }
  }

  return targets;
};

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
export const reachedFrom = (file: string) => traverse(file, importsOf);

const packageContract = "test/package-contract.test.ts";
const overlap = "test/reload-overlap.test.ts";
const contracts = "test/contracts.test.ts";
const pluginSettings = "test/plugin-settings.test.ts";

// Runtime consumers whose paths cannot be inferred from their imports or literal file URLs.
const runtimeConsumers = {
  "agents/": [
    "src/feature/agents/registration.ts",
    "test/plugin-review/children.test.ts",
    packageContract,
  ],
  "dist/": [packageContract, pluginSettings],
  "skills/": ["src/feature/agents/registration.ts", packageContract],
  "test/machines/fixtures/": ["test/machines-inventory.test.ts"],
  "test/overlap/": [overlap],
  "test/package-fixtures/": [packageContract],
  "test/stored/": [contracts],
  "test/wire/": [contracts],
  "vite.config.ts": [packageContract, pluginSettings],
};

const runtimeImports = new Map<string, readonly string[]>([
  [contracts, ["test/wire/worker.ts"]],
  [packageContract, ["src/index.ts", "src/gui.ts", "src/rpc.ts", "src/tui.ts"]],
  [pluginSettings, ["src/gui.ts"]],
]);

const consumersOf = (file: string) =>
  Object.entries(runtimeConsumers).flatMap(([input, consumers]) =>
    (input.endsWith("/") ? file.startsWith(input) : file === input)
      ? consumers
      : []
  );

interface TestEntry {
  readonly file: string;
  readonly reach: ReadonlySet<string>;
}

const makeTestEntry = () => {
  const cache = new Map<string, readonly string[]>();

  const dependencies = (file: string) => {
    const cached = cache.get(file);

    if (cached !== undefined) {
      return cached;
    }

    const inputs = [...importsOf(file), ...(runtimeImports.get(file) ?? [])];
    cache.set(file, inputs);

    return inputs;
  };

  return (file: string): TestEntry => ({
    file,
    reach: traverse(file, dependencies),
  });
};

/** Only split import-only wrappers whose children register tests and import any wrapper setup themselves. */
const wrapperChildren = (
  entry: TestEntry,
  testEntry: ReturnType<typeof makeTestEntry>
) => {
  const imports: string[] = [];
  let rest = textOf(entry.file);

  while (rest.trim() !== "") {
    const match = SIDE_EFFECT_IMPORT.exec(rest);

    if (match === null) {
      return [];
    }

    const imported = resolveImport(entry.file, match.groups?.specifier ?? "");

    if (imported === undefined) {
      return [];
    }

    imports.push(imported);
    rest = rest.slice(match[0].length);
  }

  const children = imports
    .values()
    .filter((file) => file !== HARNESS)
    .map(testEntry)
    .toArray();

  if (
    children.some(
      ({ file, reach }) =>
        !file.startsWith(`${entry.file.slice(0, -".test.ts".length)}/`) ||
        !BUN_TEST_IMPORT.test(textOf(file)) ||
        (imports.includes(HARNESS) && !reach.has(HARNESS))
    )
  ) {
    return [];
  }

  return children;
};

const entries = (testEntry: ReturnType<typeof makeTestEntry>) => {
  const tests = readdirSync(path.join(packageRoot, "test"), {
    encoding: "utf-8",
    recursive: true,
  })
    .filter(
      (name) => name.endsWith(".test.ts") && isFile(path.join("test", name))
    )
    .toSorted()
    .map((name) => path.join("test", name));

  const topLevel = tests
    .values()
    .filter((file) => path.dirname(file) === "test")
    .map(testEntry)
    .toArray();

  // The tools runner also owns standalone nested tests such as the CI and controls harnesses.
  return [
    ...topLevel,
    ...tests
      .values()
      .filter(
        (file) =>
          path.dirname(file) !== "test" &&
          !topLevel.some(({ reach }) => reach.has(file))
      )
      .map(testEntry),
  ];
};

const broadChange = (file: string) => {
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
};

/** Controls cannot narrow a non-imported runtime input to individual mutation guards. */
export const controlsFallback = (changed: ReadonlySet<string>) => {
  const roots = entries(makeTestEntry());

  for (const file of changed) {
    const reason = broadChange(file);

    if (reason !== undefined) {
      return reason;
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
};

export const selectTests = (changed: ReadonlySet<string>) => {
  const testEntry = makeTestEntry();
  const roots = entries(testEntry);
  const hits = new Set<string>();

  const full = (reason: string) => ({
    reason,
    tests: roots.map(({ file }) => file),
  });

  for (const file of changed) {
    const reason = broadChange(file);

    if (reason !== undefined) {
      return full(reason);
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

  const tests = roots.flatMap((root) => {
    if (!reached(root)) {
      return [];
    }

    const children = wrapperChildren(root, testEntry);
    const selected = children.filter(reached);

    // Keep the normal shard when there is no benefit to splitting it.
    return hits.has(root.file) ||
      selected.length === 0 ||
      selected.length === children.length
      ? [root.file]
      : selected.map(({ file }) => file);
  });

  return { reason: undefined, tests: [...new Set(tests)].toSorted() };
};

export const selectChanged = (ref: string) => selectTests(changedFiles(ref));

if (import.meta.main) {
  const args = process.argv.slice(2);
  const ref = args.find((arg) => !arg.startsWith("--")) ?? defaultRef();

  const { reason, tests } = selectChanged(ref);

  process.stderr.write(
    `${tests.length} test file(s) selected since ${ref}${reason === undefined ? "" : `; full suite (${reason})`}\n`
  );

  if (!args.includes("--run")) {
    process.stdout.write(tests.map((test) => `${test}\n`).join(""));
  } else if (tests.length > 0) {
    const { status } = spawnSync(
      process.execPath,
      ["test/run.ts", "--selected", ...tests],
      { cwd: packageRoot, stdio: "inherit" }
    );

    process.exitCode = status ?? 1;
  }
}
