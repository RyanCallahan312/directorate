import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..");

interface Diagnostic {
  readonly code: string;
  readonly column: number;
  readonly file: string;
  readonly line: number;
  readonly message: string;
  readonly rule: string | undefined;
  readonly severity: string;
}

const diagnosticPattern =
  /^(?<file>[^(\r\n]+)\((?<line>\d+),(?<column>\d+)\): (?<severity>error|warning|suggestion|message) (?<code>TS\d+): (?<message>.+?)(?: effect\((?<rule>[a-zA-Z0-9]+)\))?$/u;

const parseDiagnostics = (stdout: string): readonly Diagnostic[] => {
  const diagnostics: Diagnostic[] = [];

  for (const rawLine of stdout.split(/\r?\n/u)) {
    const match = diagnosticPattern.exec(rawLine);

    if (match?.groups === undefined) {
      continue;
    }

    const { code, column, file, line, message, rule, severity } = match.groups;

    if (
      code === undefined ||
      column === undefined ||
      file === undefined ||
      line === undefined ||
      message === undefined ||
      severity === undefined
    ) {
      continue;
    }

    diagnostics.push({
      code,
      column: Number(column),
      file,
      line: Number(line),
      message,
      rule,
      severity,
    });
  }

  return diagnostics;
};

const runEffectTsgo = async (
  tsconfig: string,
  files: readonly (readonly [string, string])[]
) => {
  const cacheDir = path.join(repoRoot, ".cache", "effect-skill-examples");
  mkdirSync(cacheDir, { recursive: true });
  const dir = mkdtempSync(path.join(cacheDir, "effect-tsgo-witness-"));

  try {
    const tsconfigPath = path.join(dir, "tsconfig.json");
    writeFileSync(tsconfigPath, tsconfig);

    for (const [relativePath, content] of files) {
      const fullPath = path.join(dir, relativePath);
      mkdirSync(path.dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, content);
    }

    const child = Bun.spawn(
      [
        process.execPath,
        "run",
        "--silent",
        "tsrs",
        "--noEmit",
        "--pretty",
        "false",
        "-p",
        tsconfigPath,
      ],
      {
        cwd: repoRoot,
        stderr: "pipe",
        stdin: "ignore",
        stdout: "pipe",
        timeout: 30_000,
      }
    );

    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);

    return {
      diagnostics: parseDiagnostics(stdout),
      exitCode,
      stderr,
      stdout,
    };
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
};

const packageTsconfig = JSON.stringify(
  {
    compilerOptions: {
      rootDir: ".",
    },
    extends: "../../../packages/opencode-directorate/tsconfig.json",
    include: ["./**/*.ts"],
  },
  null,
  2
);

const baseTsconfig = JSON.stringify(
  {
    compilerOptions: {
      composite: false,
      incremental: false,
      noEmit: true,
      rootDir: ".",
      types: ["node", "bun"],
    },
    extends: "../../../tsconfig.base.json",
    include: ["./**/*.ts"],
  },
  null,
  2
);

test.concurrent("patched tsrs exits 0 with zero diagnostics on a clean fixture", async () => {
  const result = await runEffectTsgo(packageTsconfig, [
    [
      "clean.ts",
      [
        'import { Context, Effect, Schema } from "effect";',
        "",
        "export class CleanId extends Schema.Class<",
        "  CleanId,",
        "  { readonly brand: unique symbol }",
        '>("witness/CleanId")({',
        "  value: Schema.String,",
        "}) {}",
        "",
        "export class CleanFailure extends Schema.TaggedError<",
        "  CleanFailure,",
        "  { readonly brand: unique symbol }",
        '>()("CleanFailure", {',
        "  message: Schema.String,",
        "}) {}",
        "",
        "class CleanService extends Context.Service<",
        "  CleanService,",
        "  { readonly count: () => number }",
        '>()("witness/CleanService") {}',
        "",
        "export const cleanProgram: Effect.Effect<number, CleanFailure> =",
        "  Effect.tryPromise({",
        "    catch: () => new CleanFailure({ message: 'failed' }),",
        "    try: () => Promise.resolve(1),",
        "  }).pipe(",
        "    Effect.flatMap((n) =>",
        "      CleanService.use((service) => Effect.succeed(n + service.count()))",
        "    ),",
        "    Effect.provideService(CleanService, { count: () => 2 })",
        "  );",
        "",
      ].join("\n"),
    ],
  ]);

  assert.equal(result.exitCode, 0, result.stdout + result.stderr);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
  assert.deepEqual(result.diagnostics, []);
});

test.concurrent("patched tsrs reports unknownInEffectCatch, globalErrorInEffectFailure, and missingEffectContext with exact spans", async () => {
  const result = await runEffectTsgo(packageTsconfig, [
    [
      "violations.ts",
      [
        'import { Context, Effect } from "effect";',
        "",
        "class NeedsService extends Context.Service<",
        "  NeedsService,",
        "  { readonly ping: () => number }",
        '>()("witness/NeedsService") {}',
        "",
        "export const badCatch = Effect.tryPromise({",
        "  catch: (cause) => cause,",
        "  try: () => Promise.resolve(1),",
        "});",
        "",
        'export const badFailure = Effect.fail(new Error("boom"));',
        "",
        "export const missingContext: Effect.Effect<number> = NeedsService.use((s) =>",
        "  Effect.succeed(s.ping())",
        ");",
        "",
      ].join("\n"),
    ],
  ]);

  assert.notEqual(
    result.exitCode,
    0,
    "expected non-zero exit for Effect errors"
  );
  assert.equal(result.stderr, "");

  const byRule = new Map(
    result.diagnostics
      .filter((diagnostic) => diagnostic.rule !== undefined)
      .map((diagnostic) => [diagnostic.rule, diagnostic])
  );

  const unknownCatch = byRule.get("unknownInEffectCatch");
  assert.ok(unknownCatch, result.stdout);
  assert.equal(unknownCatch.severity, "error");
  assert.ok(unknownCatch.file.endsWith("/violations.ts"), unknownCatch.file);
  assert.equal(unknownCatch.line, 8);
  assert.equal(unknownCatch.column, 25);

  const globalError = byRule.get("globalErrorInEffectFailure");
  assert.ok(globalError, result.stdout);
  assert.equal(globalError.severity, "error");
  assert.ok(globalError.file.endsWith("/violations.ts"), globalError.file);
  assert.equal(globalError.line, 13);
  assert.equal(globalError.column, 39);

  const missingContext = byRule.get("missingEffectContext");
  assert.ok(missingContext, result.stdout);
  assert.equal(missingContext.severity, "error");
  assert.ok(
    missingContext.file.endsWith("/violations.ts"),
    missingContext.file
  );
  assert.equal(missingContext.line, 15);
  assert.equal(missingContext.column, 14);
});

test.concurrent("patched tsrs fails exit code on Effect LS suggestions via ignoreEffectSuggestionsInTscExitCode: false", async () => {
  const [basePromoted, packagePromoted, packageSuggestion] = await Promise.all([
    runEffectTsgo(baseTsconfig, [
      [
        "unbranded.ts",
        [
          'import { Schema } from "effect";',
          "",
          'export class Unbranded extends Schema.Class<Unbranded>("witness/Unbranded")({',
          "  name: Schema.String,",
          "}) {}",
          "",
        ].join("\n"),
      ],
    ]),
    runEffectTsgo(packageTsconfig, [
      [
        "unbranded.ts",
        [
          'import { Schema } from "effect";',
          "",
          'export class Unbranded extends Schema.Class<Unbranded>("witness/Unbranded")({',
          "  name: Schema.String,",
          "}) {}",
          "",
        ].join("\n"),
      ],
    ]),
    runEffectTsgo(packageTsconfig, [
      [
        "tagged-struct.ts",
        [
          'import { Schema } from "effect";',
          "",
          "export const Tagged = Schema.Struct({",
          '  _tag: Schema.Literal("Example"),',
          "  value: Schema.String,",
          "});",
          "",
        ].join("\n"),
      ],
    ]),
  ]);

  assert.notEqual(
    basePromoted.exitCode,
    0,
    "expected error schemaClassMissingBrand to fail tsconfig.base.json exit code"
  );
  assert.equal(basePromoted.stderr, "");
  assert.equal(basePromoted.diagnostics.length, 1, basePromoted.stdout);
  const [baseDiag] = basePromoted.diagnostics;
  assert.ok(baseDiag);
  assert.equal(baseDiag.severity, "error");
  assert.equal(baseDiag.rule, "schemaClassMissingBrand");
  assert.ok(baseDiag.file.endsWith("/unbranded.ts"), baseDiag.file);
  assert.equal(baseDiag.line, 3);
  assert.equal(baseDiag.column, 45);

  assert.notEqual(
    packagePromoted.exitCode,
    0,
    "expected schemaClassMissingBrand error in package tsconfig"
  );
  assert.equal(packagePromoted.stderr, "");
  assert.equal(packagePromoted.diagnostics.length, 1, packagePromoted.stdout);
  const [promotedDiag] = packagePromoted.diagnostics;
  assert.ok(promotedDiag);
  assert.equal(promotedDiag.severity, "error");
  assert.equal(promotedDiag.rule, "schemaClassMissingBrand");
  assert.equal(promotedDiag.line, 3);
  assert.equal(promotedDiag.column, 45);

  assert.notEqual(
    packageSuggestion.exitCode,
    0,
    "expected suggestion schemaStructWithTag to fail package tsconfig exit code"
  );
  assert.equal(packageSuggestion.stderr, "");
  assert.equal(
    packageSuggestion.diagnostics.length,
    1,
    packageSuggestion.stdout
  );
  const [pkgSuggestionDiag] = packageSuggestion.diagnostics;
  assert.ok(pkgSuggestionDiag);
  assert.equal(pkgSuggestionDiag.severity, "suggestion");
  assert.equal(pkgSuggestionDiag.rule, "schemaStructWithTag");
  assert.ok(
    pkgSuggestionDiag.file.endsWith("/tagged-struct.ts"),
    pkgSuggestionDiag.file
  );
  assert.equal(pkgSuggestionDiag.line, 3);
  assert.equal(pkgSuggestionDiag.column, 23);
});

test.concurrent("the shared tsrs policy requires concurrency everywhere and restricts dates in src", async () => {
  const fixture = [
    'import { Effect } from "effect";',
    "export const values = Effect.all([Effect.succeed(1), Effect.succeed(2)]);",
    "export const now = Effect.sync(() => Date.now());",
    "",
  ].join("\n");

  // Preserve the real config's relative overrides without placing fixtures in src or test.
  const config = readFileSync(
    path.join(repoRoot, "packages/opencode-directorate/tsconfig.json"),
    "utf-8"
  );

  const result = await runEffectTsgo(
    config.replace("../../tsconfig.base.json", "../../../tsconfig.base.json"),
    [
      ["src/timing.ts", fixture],
      [
        "test/timing.ts",
        [
          fixture,
          'import { Schema } from "effect";',
          'export const Tagged = Schema.Struct({ _tag: Schema.Literal("Test") });',
        ].join("\n"),
      ],
    ]
  );

  assert.notEqual(result.exitCode, 0, result.stdout + result.stderr);
  assert.equal(result.stderr, "");

  const errors = result.diagnostics.filter(
    (diagnostic) => diagnostic.severity === "error"
  );

  assert.deepEqual(
    errors
      .map(({ rule }) => rule)
      .toSorted((a, b) => (a ?? "").localeCompare(b ?? "")),
    [
      "globalDateInEffect",
      "missingConcurrencyOption",
      "missingConcurrencyOption",
    ],
    result.stdout
  );
  assert.ok(
    errors
      .filter(({ rule }) => rule === "globalDateInEffect")
      .every(({ file }) => file.endsWith("/src/timing.ts")),
    result.stdout
  );
  assert.ok(
    result.diagnostics.some(
      ({ file, rule, severity }) =>
        file.endsWith("/test/timing.ts") &&
        rule === "schemaStructWithTag" &&
        severity === "suggestion"
    ),
    result.stdout
  );
});

test.concurrent("tsconfig.base.json allows named Effect imports and enforces noUncheckedSideEffectImports", async () => {
  const [namedImport, badSideEffectImport] = await Promise.all([
    runEffectTsgo(baseTsconfig, [
      [
        "named-import.ts",
        [
          'import { Effect } from "effect";',
          "",
          "export const value = Effect.succeed(1);",
          "",
        ].join("\n"),
      ],
    ]),
    runEffectTsgo(baseTsconfig, [
      [
        "side-effect.ts",
        [
          'import "./nonexistent-side-effect.ts";',
          "export const ok = 1;",
          "",
        ].join("\n"),
      ],
    ]),
  ]);

  assert.equal(
    namedImport.exitCode,
    0,
    namedImport.stdout + namedImport.stderr
  );
  assert.equal(namedImport.stdout, "");
  assert.equal(namedImport.stderr, "");

  assert.notEqual(
    badSideEffectImport.exitCode,
    0,
    "expected unresolved side-effect import to fail under noUncheckedSideEffectImports"
  );
  assert.equal(badSideEffectImport.stderr, "");
  assert.ok(
    badSideEffectImport.diagnostics.some(
      (diagnostic) =>
        diagnostic.code === "TS2882" &&
        diagnostic.file.endsWith("/side-effect.ts") &&
        diagnostic.line === 1
    ),
    badSideEffectImport.stdout
  );
});
