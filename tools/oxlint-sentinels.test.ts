import { afterAll, describe, test } from "bun:test";
import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { isBuiltin } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  isImportDeclaration,
  isNamedImports,
  isStringLiteral,
} from "tsrs/ast/is";
import { API } from "tsrs/async";

import { decodeOxlintOutput } from "../packages/opencode-directorate/test/ci/oxlint-output.ts";
import {
  PERMANENT_ALLOWANCES,
  isGlobAllowance,
  matchesAllowancePath,
} from "./oxlint/directorate/rules/node-builtins-policy.ts";

const ignoredBuiltins = new Set(["bun", "undici", "ws"]);

const canonicalNodeBuiltin = (specifier: string): string | undefined => {
  if (
    ignoredBuiltins.has(specifier) ||
    (specifier.includes(":") && !specifier.startsWith("node:"))
  ) {
    return undefined;
  }

  if (!isBuiltin(specifier)) {
    return undefined;
  }

  return specifier.startsWith("node:") ? specifier : `node:${specifier}`;
};

const repoRoot = path.resolve(import.meta.dirname, "..");
const oxlintConfig = path.join(repoRoot, "oxlint.config.ts");

interface SentinelOutcome {
  readonly code: number;
  readonly diagnostics: readonly string[];
  readonly files: number;
  readonly stderr: string;
}

const validateSentinel = (
  outcome: SentinelOutcome,
  expectedCodes: readonly string[]
) => {
  assert.equal(
    outcome.stderr,
    "",
    `oxlint emitted unexpected stderr: ${outcome.stderr}`
  );
  assert.equal(outcome.files, 1, "oxlint should lint exactly one fixture file");

  if (expectedCodes.length === 0) {
    assert.equal(
      outcome.code,
      0,
      `clean fixture should exit 0; got ${outcome.diagnostics.join(", ")}`
    );
  } else {
    assert.notEqual(
      outcome.code,
      0,
      `violating fixture must exit non-zero (expected ${expectedCodes.join(", ")})`
    );
  }

  assert.deepEqual(outcome.diagnostics.toSorted(), expectedCodes.toSorted());
};

const runOxlintFixture = async (
  dir: string,
  filename: string,
  content: string,
  configPath = oxlintConfig
) => {
  const file = path.join(dir, filename);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);

  const proc = Bun.spawn(
    [
      process.execPath,
      "run",
      "--silent",
      "oxlint",
      "--config",
      configPath,
      "--format",
      "json",
      "--no-ignore",
      file,
    ],
    {
      cwd: repoRoot,
      stderr: "pipe",
      stdin: "ignore",
      stdout: "pipe",
    }
  );

  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);

  if (stderr !== "") {
    return { code, diagnostics: [], files: 0, messages: [], stderr };
  }

  const parsed = decodeOxlintOutput(JSON.parse(stdout));

  return {
    code,
    diagnostics: parsed.diagnostics.map((diagnostic) => diagnostic.code),
    files: parsed.number_of_files,
    messages: parsed.diagnostics.map((diagnostic) => diagnostic.message),
    stderr,
  };
};

const fixtureRoots: string[] = [];

const makeFixtureDir = async () => {
  const base = path.join(repoRoot, ".cache", "oxlint-sentinels");
  await mkdir(base, { recursive: true });

  const dir = await mkdtemp(
    path.join(await realpath(base), "directorate-oxlint-sentinel-")
  );

  fixtureRoots.push(dir);
  await writeFile(
    path.join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        module: "NodeNext",
        target: "ES2022",
        strict: true,
        types: ["bun"],
        skipLibCheck: true,
      },
      include: ["**/*.ts", "**/*.mts", "**/*.cts"],
    })
  );

  return dir;
};

afterAll(async () => {
  await Promise.all(
    fixtureRoots.map(async (root) => {
      await rm(root, { force: true, recursive: true });
    })
  );
});

test.concurrent("effect-starter/no-global-this-or-declare-module fires on violating fixtures and passes clean fixtures", async () => {
  const dir = await makeFixtureDir();

  const clean = await runOxlintFixture(
    dir,
    "clean-global.ts",
    "export const read = (value: number) => value + 1;\n"
  );

  validateSentinel(clean, []);

  const globalThisViolation = await runOxlintFixture(
    dir,
    "violates-global-this.ts",
    "export const read = () => globalThis;\n"
  );

  validateSentinel(globalThisViolation, [
    "effect-starter(no-global-this-or-declare-module)",
    "strict(no-ambient-module-or-global-this)",
  ]);

  const declareModuleViolation = await runOxlintFixture(
    dir,
    "violates-declare-module.ts",
    'declare module "ambient-sentinel" {\n  export const flag: boolean;\n}\n'
  );

  validateSentinel(declareModuleViolation, [
    "effect-starter(no-global-this-or-declare-module)",
    "strict(no-ambient-module-or-global-this)",
  ]);
});

test.concurrent("xstate-effect/no-inline-effect fires on inline action and spawn fixtures and passes clean fixtures", async () => {
  const dir = await makeFixtureDir();

  const clean = await runOxlintFixture(
    dir,
    "clean-xstate.ts",
    [
      "interface Enqueue {",
      "  (action: string, params: number): void;",
      "  readonly spawn: (actor: string) => void;",
      "}",
      "",
      "export const dispatch = (enq: Enqueue) => {",
      '  enq("save", 1);',
      '  enq.spawn("worker");',
      "};",
      "",
    ].join("\n")
  );

  validateSentinel(clean, []);

  const inlineActionViolation = await runOxlintFixture(
    dir,
    "violates-inline-action.ts",
    [
      'import { Effect } from "effect";',
      "",
      "export const dispatch = (",
      "  enq: (action: () => Effect.Effect<number>) => void",
      ") => {",
      "  enq(() => Effect.succeed(1));",
      "};",
      "",
    ].join("\n")
  );

  validateSentinel(inlineActionViolation, ["xstate-effect(no-inline-effect)"]);

  const inlineSpawnViolation = await runOxlintFixture(
    dir,
    "violates-inline-spawn.ts",
    [
      'import { Effect } from "effect";',
      "",
      "export const dispatch = (",
      "  enq: { readonly spawn: (logic: number) => void },",
      "  createEffectLogic: (run: () => Effect.Effect<number>) => number",
      ") => {",
      "  enq.spawn(createEffectLogic(() => Effect.succeed(1)));",
      "};",
      "",
    ].join("\n")
  );

  validateSentinel(inlineSpawnViolation, ["xstate-effect(no-inline-effect)"]);
});

test("sentinel validator rejects loader stderr, extra diagnostics, and clean exits on violations", () => {
  assert.throws(() => {
    validateSentinel(
      {
        code: 1,
        diagnostics: ["xstate-effect(no-inline-effect)"],
        files: 1,
        stderr: "Failed to load JS plugin",
      },
      ["xstate-effect(no-inline-effect)"]
    );
  }, /unexpected stderr/u);

  assert.throws(() => {
    validateSentinel(
      {
        code: 1,
        diagnostics: [
          "xstate-effect(no-inline-effect)",
          "eslint(no-unused-vars)",
        ],
        files: 1,
        stderr: "",
      },
      ["xstate-effect(no-inline-effect)"]
    );
  }, /AssertionError/u);

  assert.throws(() => {
    validateSentinel(
      {
        code: 0,
        diagnostics: ["effect-starter(no-global-this-or-declare-module)"],
        files: 1,
        stderr: "",
      },
      ["effect-starter(no-global-this-or-declare-module)"]
    );
  }, /must exit non-zero/u);
});

const writeMirroredRootConfig = async (dir: string) => {
  const configPath = path.join(dir, "oxlint.config.ts");

  await writeFile(
    configPath,
    [
      'import { createRequire } from "node:module";',
      'import path from "node:path";',
      `import rootConfig from ${JSON.stringify(pathToFileURL(oxlintConfig).href)};`,
      "",
      `const root = ${JSON.stringify(repoRoot)};`,
      'const requireFromRoot = createRequire(path.join(root, "package.json"));',
      "",
      "const rebase = (specifier) =>",
      '  specifier.startsWith(".")',
      "    ? path.resolve(root, specifier)",
      "    : requireFromRoot.resolve(specifier);",
      "",
      "const mirror = (config) => ({",
      "  ...config,",
      "  extends: config.extends?.map((entry) =>",
      '    typeof entry === "string" ? rebase(entry) : mirror(entry)',
      "  ),",
      "  jsPlugins: config.jsPlugins?.map((plugin) =>",
      '    typeof plugin === "string"',
      "      ? rebase(plugin)",
      "      : { ...plugin, specifier: rebase(plugin.specifier) }",
      "  ),",
      "});",
      "",
      "export default mirror(rootConfig);",
      "",
    ].join("\n")
  );

  return configPath;
};

describe("shared Oxlint presets", () => {
  const cases = [
    {
      content: [
        'import { Effect, Schema } from "effect";',
        "",
        "class BadInput extends Schema.TaggedError<",
        "  BadInput,",
        "  { readonly brand: unique symbol }",
        '>()("BadInput", { message: Schema.String }) {}',
        "",
        'export const run = Effect.fn("Example.run")(function* run(value: string) {',
        '  if (value === "") {',
        '    return yield* new BadInput({ message: "empty" });',
        "  }",
        "",
        "  return value;",
        "});",
        "",
      ].join("\n"),
      expected: [],
      file: "src/tagged-error.ts",
    },
    {
      content:
        "// oxlint-disable-next-line typescript/no-unsafe-type-assertion\nexport const narrow = (input:unknown) => input as string;\n",
      expected: [
        "anti-slop(no-disabled-type-assertion-rules)",
        "anti-slop(no-unknown-parameters)",
        "anti-slop(require-safety-comment-for-type-assertion)",
        "strict(no-type-assertions)",
      ],
      file: "test/disabled-type-assertion.ts",
    },
    {
      content:
        'export interface ManualTag {\n  readonly _tag: "ManualTag";\n}\n',
      expected: [
        "anti-slop-effect(no-manual-tagged-type)",
        "strict(no-handwritten-object-type)",
      ],
      file: "src/manual-tagged-type.ts",
    },
    {
      content: [
        'import { Effect, Schema } from "effect";',
        "",
        'class BadInput extends Schema.TaggedError<BadInput>()("BadInput", {}) {}',
        "",
        "export const recover = Effect.fail(new BadInput()).pipe(",
        '  Effect.catch((error) => Effect.succeed(error._tag === "BadInput")),',
        ");",
        "",
      ].join("\n"),
      expected: [
        "promise(prefer-await-to-callbacks)",
        "anti-slop-effect(no-manual-effect-error-tag)",
        "strict(no-name-comparison)",
        "strict(no-direct-tag-branching)",
      ],
      file: "src/manual-effect-error-tag.ts",
    },
    {
      content:
        'const ExampleError = Error;\n\nexport const make = () => ExampleError("oops");\n',
      expected: ["anti-slop-effect(throw-new-error)"],
      file: "src/raw-error.ts",
    },
    {
      content:
        'import { Effect } from "effect";\n\nexport const run = Effect.gen(function* run() {\n  yield* Effect.void;\n  throw new Error("boom");\n});\n',
      expected: [
        "strict(no-exported-plain-effect-gen)",
        "anti-slop-effect(throw-in-effect-gen)",
      ],
      file: "src/throw-in-gen.ts",
    },
    {
      content:
        'import { Effect } from "effect";\n\nexport const load = () => Effect.promise(async () => await Promise.resolve(1));\n',
      expected: ["strict(no-promise-without-catch)"],
      file: "src/promise-without-catch.ts",
    },
    {
      content:
        'import { Effect } from "effect";\n\nexport const run = Effect.fn("run")(function* run() {\n  return yield* Effect.succeed(1);\n});\n',
      expected: ["strict(effect-fn-naming-convention)"],
      file: "src/bad-fn-name.ts",
    },
    {
      content: "export const value = 1;\n",
      expected: ["anti-slop-effect(no-test-code-in-src)"],
      file: "src/misplaced.test.ts",
    },
    {
      content: 'export const dependency: unknown = require("effect");\n',
      expected: [
        "typescript(no-require-imports)",
        "node(global-require)",
        "unicorn(prefer-module)",
      ],
      file: "src/require-import.ts",
    },
  ];

  for (const { content, expected, file } of cases) {
    test.concurrent(file, async () => {
      const dir = await makeFixtureDir();
      const config = await writeMirroredRootConfig(dir);

      const result = await runOxlintFixture(
        dir,
        `packages/opencode-directorate/${file}`,
        content,
        config
      );

      validateSentinel(result, expected);
    });
  }
});

describe("strict/no-manual-test-process-control", () => {
  test.concurrent("rejects group signalling and allows PID liveness probes via the root config", async () => {
    const dir = await makeFixtureDir();
    const config = await writeMirroredRootConfig(dir);

    const support = path.join(dir, "packages/opencode-directorate/test");
    await mkdir(support, { recursive: true });
    await writeFile(
      path.join(support, "process.ts"),
      "export const probeSync = (args: readonly string[]) => args;\n"
    );

    const [probe, group, shell, ownedLauncher] = await Promise.all([
      runOxlintFixture(
        dir,
        "packages/opencode-directorate/test/process-probe.ts",
        "export const probe = (pid: number) => process.kill(pid, 0);\n",
        config
      ),
      runOxlintFixture(
        dir,
        "packages/opencode-directorate/test/process-group.mjs",
        'export const terminate = (pid) => process.kill(-pid, "SIGKILL");\n',
        config
      ),
      runOxlintFixture(
        dir,
        "tools/process-shell.ts",
        'export const terminate = () => Bun.spawn(["sh", "-c", "killall opencode"]);\n',
        config
      ),
      runOxlintFixture(
        dir,
        "tools/process-owned-launcher.ts",
        'import { probeSync } from "../packages/opencode-directorate/test/process.ts";\n\nexport const terminate = () => probeSync(["sh", "-c", "killall opencode"]);\n',
        config
      ),
    ]);

    const expected = ["strict(no-manual-test-process-control)"];
    validateSentinel(probe, []);
    validateSentinel(group, expected);
    validateSentinel(shell, expected);
    validateSentinel(ownedLauncher, expected);
  });
});

test.concurrent("strict/no-node-builtins fires on .ts, .mjs, and timer-exception test files via root oxlint.config.ts", async () => {
  const dir = await makeFixtureDir();
  const mirroredConfig = await writeMirroredRootConfig(dir);

  const cleanTs = await runOxlintFixture(
    dir,
    "packages/opencode-directorate/test/sentinel-clean.ts",
    "export const value = 1;\n",
    mirroredConfig
  );

  validateSentinel(cleanTs, []);

  const violatingTs = await runOxlintFixture(
    dir,
    "packages/opencode-directorate/test/sentinel-violate.ts",
    [
      'import { readFileSync } from "node:fs";',
      "",
      'export const read = (file: string) => readFileSync(file, "utf-8");',
      "",
    ].join("\n"),
    mirroredConfig
  );

  validateSentinel(violatingTs, ["strict(no-node-builtins)"]);

  const violatingMjs = await runOxlintFixture(
    dir,
    "packages/opencode-directorate/test/sentinel-violate.mjs",
    [
      'import { readFileSync } from "node:fs";',
      "",
      'export const read = (file) => readFileSync(file, "utf-8");',
      "",
    ].join("\n"),
    mirroredConfig
  );

  validateSentinel(violatingMjs, ["strict(no-node-builtins)"]);

  const cleanTimerException = await runOxlintFixture(
    dir,
    "packages/opencode-directorate/test/overlap/stuck-worker.ts",
    "export const timer = setTimeout(() => { process.exitCode = 1; }, 10);\n",
    mirroredConfig
  );

  validateSentinel(cleanTimerException, []);

  const violatingTimerException = await runOxlintFixture(
    dir,
    "packages/opencode-directorate/test/overlap/stuck-worker.ts",
    [
      'import { readFileSync } from "node:fs";',
      "",
      "export const timer = setTimeout(() => { process.exitCode = 1; }, 10);",
      "",
      'export const read = (file: string) => readFileSync(file, "utf-8");',
      "",
    ].join("\n"),
    mirroredConfig
  );

  validateSentinel(violatingTimerException, ["strict(no-node-builtins)"]);
});

test.concurrent("strict wait, slot, and platform rules cover executable test helpers", async () => {
  const dir = await makeFixtureDir();
  const mirroredConfig = await writeMirroredRootConfig(dir);
  const prefix = "packages/opencode-directorate/test";

  const cases = [
    [
      "jsx",
      "no-native-wait",
      "const runtime = Bun;\nconst { sleep } = runtime;\n\nexport const wait = () => sleep(10);\n",
      'import { Effect } from "effect";\n\nexport const wait = () => Effect.sleep("10 millis");\n',
    ],
    [
      "cjs",
      "no-process-storage-slot",
      'module.exports.read = () => process[Symbol.for("fixture")];\n',
      'module.exports.read = () => new Map([[Symbol.for("fixture"), 1]]);\n',
    ],
    [
      "mjs",
      "prefer-effect-platform-service",
      'import { Effect, Schema } from "effect";\n\nclass ReadError extends Schema.TaggedError()("ReadError", { cause: Schema.Unknown }) {}\n\nexport const read = Effect.tryPromise({\n  try: () => Bun.file("fixture.txt").text(),\n  catch: (cause) => new ReadError({ cause }),\n});\n',
      'import { Effect, FileSystem } from "effect";\n\nexport const read = Effect.fn("Example.read")(function* read() {\n  const fs = yield* FileSystem.FileSystem;\n\n  return yield* fs.readFileString("fixture.txt");\n});\n',
    ],
  ] as const;

  await Promise.all(
    cases.map(async ([extension, rule, violating, legal]) => {
      const [negative, positive] = await Promise.all([
        runOxlintFixture(
          dir,
          `${prefix}/violating.${extension}`,
          violating,
          mirroredConfig
        ),
        runOxlintFixture(
          dir,
          `${prefix}/legal.${extension}`,
          legal,
          mirroredConfig
        ),
      ]);

      validateSentinel(negative, [`strict(${rule})`]);
      validateSentinel(positive, []);
    })
  );
});

test("directorate/module-boundaries names the importer, resolved target, and legal entry", async () => {
  // Use a real source path so the rule resolves against the package's graph.
  const review = path.join(
    repoRoot,
    "packages/opencode-directorate/src/review"
  );

  const dir = await mkdtemp(path.join(review, "module-boundary-sentinel-"));

  try {
    const name = "entry.jsx";

    const violating = await runOxlintFixture(
      dir,
      name,
      'import { ReviewObservation } from "#dispatch/ports.js";\n\nexport const observation = () => ReviewObservation;\n'
    );

    validateSentinel(violating, ["directorate(module-boundaries)"]);
    const [message] = violating.messages;
    assert.ok(message !== undefined && message !== "");
    assert.ok(
      message.includes(`Importer "src/review/${path.basename(dir)}/${name}"`)
    );
    assert.ok(message.includes('"src/dispatch/ports.ts"'));
    assert.ok(message.includes('public entry "#dispatch/dispatch.ts"'));

    const clean = await runOxlintFixture(
      dir,
      name,
      'import { ReviewObservation } from "#dispatch/dispatch.js";\n\nexport const observation = () => ReviewObservation;\n'
    );

    validateSentinel(clean, []);

    const cts = await runOxlintFixture(
      dir,
      "entry.cts",
      'import dependency = require("#dispatch/ports.js");\n\nexport = dependency;\n'
    );

    validateSentinel(cts, ["directorate(module-boundaries)"]);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

const loaderFor = (filePath: string): "js" | "jsx" | "ts" | "tsx" => {
  if (filePath.endsWith(".tsx") || filePath.endsWith(".jsx")) {
    return filePath.endsWith(".tsx") ? "tsx" : "jsx";
  }

  if (
    filePath.endsWith(".js") ||
    filePath.endsWith(".mjs") ||
    filePath.endsWith(".cjs")
  ) {
    return "js";
  }

  return "ts";
};

const TYPE_ONLY_IMPORT_PATTERN =
  /^\s*(?:import|export)\s+type\b[^;]*?\bfrom\s+["'](?<specifier>[^"']+)["']/gmu;

const DYNAMIC_OR_TYPE_BUILTIN_PATTERN =
  /\b(?:import|getBuiltinModule)\s*\(\s*["'](?<specifier>[^"']+)["']\s*\)/gu;

const referencedNodeBuiltins = (
  filePath: string,
  content: string
): ReadonlySet<string> => {
  const transpiler = new Bun.Transpiler({ loader: loaderFor(filePath) });
  const modules = new Set<string>();

  for (const entry of transpiler.scanImports(content)) {
    const canonical = canonicalNodeBuiltin(entry.path);

    if (canonical !== undefined) {
      modules.add(canonical);
    }
  }

  for (const pattern of [
    TYPE_ONLY_IMPORT_PATTERN,
    DYNAMIC_OR_TYPE_BUILTIN_PATTERN,
  ]) {
    for (const match of content.matchAll(pattern)) {
      const specifier = match.groups?.["specifier"];

      const canonical =
        specifier === undefined ? undefined : canonicalNodeBuiltin(specifier);

      if (canonical !== undefined) {
        modules.add(canonical);
      }
    }
  }

  return modules;
};

const importedMembers = async (
  api: API,
  file: string,
  content: string,
  module: string
): Promise<ReadonlySet<string>> => {
  await using parsed = await api.createSourceFile(file, content);
  const members = new Set<string>();

  for (const statement of parsed.sourceFile.statements) {
    if (
      !isImportDeclaration(statement) ||
      !isStringLiteral(statement.moduleSpecifier) ||
      canonicalNodeBuiltin(statement.moduleSpecifier.text) !== module
    ) {
      continue;
    }

    const bindings = statement.importClause?.namedBindings;

    if (bindings && isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        members.add((element.propertyName ?? element.name).text);
      }
    }
  }

  return members;
};

test("named allowances count the imported member, including aliases and erased type imports", async () => {
  await using api = new API({ cwd: repoRoot });

  const actual = await importedMembers(
    api,
    "sentinel.ts",
    [
      'import { readFileSync as read } from "fs";',
      'import type { Dirent } from "node:fs";',
      'export { writeFileSync } from "node:fs";',
      '// import { accessSync } from "node:fs";',
      'import { basename as statSync } from "node:path";',
    ].join("\n"),
    "node:fs"
  );

  assert.deepEqual([...actual].toSorted(), ["Dirent", "readFileSync"]);
});

test("node-builtins policy has no stale ratchet entries or stale permanent allowances", async () => {
  const packageFiles = [
    ...new Bun.Glob(
      "{packages,plugins}/*/{src,test}/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"
    ).scanSync({ cwd: repoRoot }),
  ].toSorted();

  const sources = new Map<string, string>();

  await Promise.all(
    packageFiles.map(async (relativePath) => {
      const content = await readFile(
        path.join(repoRoot, relativePath),
        "utf-8"
      );

      sources.set(relativePath.replaceAll("\\", "/"), content);
    })
  );

  const allowanceKeys = PERMANENT_ALLOWANCES.map(
    (entry) => `${entry.path}::${entry.module}`
  );

  assert.deepEqual(
    allowanceKeys,
    [...new Set(allowanceKeys)].toSorted(),
    "PERMANENT_ALLOWANCES must be sorted alphabetically by (path, module) with unique entries"
  );

  await using api = new API({ cwd: repoRoot });

  const stale = await Promise.all(
    PERMANENT_ALLOWANCES.map(async (allowance) => {
      const { allowedMembers, module, path: file } = allowance;

      if (isGlobAllowance(allowance)) {
        assert.ok(
          module === "node:assert/strict" || module === "node:path",
          `Node built-in boundaries require an exact file: ${module}`
        );

        const matched = [...sources].some(
          ([relativePath, content]) =>
            matchesAllowancePath(file, relativePath) &&
            referencedNodeBuiltins(relativePath, content).has(module)
        );

        return matched ? [] : [`${file} -> ${module}`];
      }

      assert.ok(
        allowedMembers !== "default" && allowedMembers.length > 0,
        `Exact Node built-in boundaries require named members: ${file} -> ${module}`
      );

      const content = sources.get(file);

      const actual =
        content === undefined
          ? undefined
          : await importedMembers(api, file, content, module);

      return allowedMembers
        .filter((member) => !(actual?.has(member) === true))
        .map((member) => `${file} -> ${module}#${member}`);
    })
  );

  const staleAllowances = stale.flat();
  assert.deepEqual(
    staleAllowances,
    [],
    `Stale PERMANENT_ALLOWANCES entries: ${staleAllowances.join(", ")}`
  );
});
