#!/usr/bin/env bun

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, relative, resolve } from "node:path";

import { $ } from "bun";
import * as ts from "typescript/ast";

import { runBunTests } from "../../../../packages/opencode-directorate/test/ci/run.ts";

const findNodeModules = (
  starts: ReadonlyArray<string>,
  requiredPath: string
) => {
  for (const start of starts) {
    let dir = resolve(start);
    while (true) {
      const candidate = join(dir, "node_modules");
      if (existsSync(join(candidate, requiredPath))) {
        return candidate;
      }
      const parent = dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
  }
  throw new Error(
    `typecheck-examples: could not locate node_modules/${requiredPath} from ${starts.join(", ")}`
  );
};

const defaultSkillRoot = resolve(import.meta.dir, "..");
const skillRoot = resolve(Bun.env.EFFECT_SKILL_ROOT ?? defaultSkillRoot);
const effectModules = findNodeModules(
  [defaultSkillRoot, process.cwd()],
  "effect/package.json"
);
const workspaceRoot = dirname(effectModules);
const fence = /^\s*(`{3,}|~{3,})(ts|tsx|typescript|mts)(?:\s+(.*?))?\s*$/i;
const suppression = /@ts-(?:ignore|nocheck|expect-error)|@effect-diagnostics/;

const containsSuppressionComment = (code: string) => {
  const scanner = ts.createScanner(false, ts.LanguageVariant.JSX, code);
  for (
    let token = scanner.scan();
    token !== ts.SyntaxKind.EndOfFile;
    token = scanner.scan()
  ) {
    if (
      (token === ts.SyntaxKind.SingleLineCommentTrivia ||
        token === ts.SyntaxKind.MultiLineCommentTrivia) &&
      suppression.test(scanner.getTokenText())
    ) {
      return true;
    }
  }
  return false;
};

function* markdownFiles(directory: string): Generator<string> {
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    const stats = statSync(path);
    if (stats.isDirectory()) {
      yield* markdownFiles(path);
    } else if (extname(path) === ".md") {
      yield path;
    }
  }
}

const examples: Array<{
  readonly source: string;
  readonly line: number;
  readonly code: string;
  readonly filename: string;
  readonly test: boolean;
  readonly allowedUnstableApis: string[];
}> = [];
const extractionFailures: string[] = [];
for (const file of markdownFiles(skillRoot)) {
  const lines = readFileSync(file, "utf8").split("\n");
  for (let index = 0; index < lines.length; index++) {
    const opening = (lines[index] ?? "").match(fence);
    if (!opening) {
      continue;
    }
    const marker = opening[1];
    if (!marker) {
      continue;
    }
    const closing = new RegExp(`^\\s*${marker[0]}{${marker.length},}\\s*$`);
    const start = index + 2;
    const body: string[] = [];
    for (
      index++;
      index < lines.length && !closing.test(lines[index] ?? "");
      index++
    ) {
      body.push(lines[index] ?? "");
    }
    if (index >= lines.length) {
      extractionFailures.push(
        `${relative(skillRoot, file)}:${start - 1} unclosed TypeScript fence`
      );
      continue;
    }
    const code = body.join("\n");
    if (containsSuppressionComment(code)) {
      extractionFailures.push(
        `${relative(skillRoot, file)}:${start} suppression directive in TypeScript example`
      );
    }
    const options = opening[3]?.split(/\s+/) ?? [];
    const test = options.includes("test");
    const extension = opening[2]?.toLowerCase() === "tsx" ? ".tsx" : ".ts";
    const allowedUnstableApis = options
      .filter((option) => option.startsWith("unstable="))
      .flatMap((option) => option.slice("unstable=".length).split(","));
    if (allowedUnstableApis.some((api) => api === "")) {
      extractionFailures.push(
        `${relative(skillRoot, file)}:${start - 1} empty unstable API permission`
      );
    }
    examples.push({
      source: relative(skillRoot, file),
      line: start,
      code,
      filename: `example-${examples.length}${test ? ".test" : ""}${extension}`,
      test,
      allowedUnstableApis,
    });
  }
}

if (extractionFailures.length > 0) {
  console.error(
    `typecheck-examples: ${extractionFailures.length} invalid example(s)\n${extractionFailures.join("\n")}`
  );
  process.exit(1);
}

if (examples.length === 0) {
  throw new Error("typecheck-examples: no TypeScript examples found");
}

const workspacePackage = await Bun.file(
  join(workspaceRoot, "package.json")
).json();
const expectedEffectVersion =
  Bun.env.EFFECT_EXPECTED_VERSION ??
  workspacePackage.catalog?.effect ??
  "4.1.0";
const installedEffectPackage = await Bun.file(
  join(effectModules, "effect/package.json")
).json();
if (installedEffectPackage.version !== expectedEffectVersion) {
  throw new Error(
    `typecheck-examples: expected effect@${expectedEffectVersion}, found effect@${installedEffectPackage.version}`
  );
}

const temporaryRoot = mkdtempSync(join(tmpdir(), "effect-skill-examples-"));
const directory = join(temporaryRoot, "examples");
let exitCode = 0;
try {
  mkdirSync(directory);
  writeFileSync(join(directory, "package.json"), '{"type":"module"}\n');
  for (const example of examples) {
    writeFileSync(
      join(directory, example.filename),
      `// ${example.source}:${example.line}\nexport {}\n${example.code}\n`
    );
  }
  const writeTsconfig = (
    path: string,
    files: string[],
    allowedUnstableApis: string[] = [],
    test = false
  ) =>
    writeFileSync(
      path,
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            lib: ["ES2022"],
            module: "NodeNext",
            moduleResolution: "NodeNext",
            moduleDetection: "force",
            verbatimModuleSyntax: true,
            allowJs: false,
            rewriteRelativeImportExtensions: true,
            erasableSyntaxOnly: true,
            strict: true,
            exactOptionalPropertyTypes: true,
            noUncheckedIndexedAccess: true,
            noImplicitOverride: true,
            noFallthroughCasesInSwitch: true,
            skipLibCheck: true,
            noErrorTruncation: true,
            forceConsistentCasingInFileNames: true,
            composite: false,
            incremental: false,
            noEmit: true,
            rootDir: directory,
            noUnusedLocals: false,
            noUnusedParameters: false,
            jsx: "preserve",
            types: test ? ["bun"] : [],
            plugins: [
              {
                name: "@effect/language-service",
                ignoreEffectSuggestionsInTscExitCode: false,
                namespaceImportPackages: ["effect", "@effect/*"],
                allowedUnstableApis,
              },
            ],
          },
          files,
        },
        null,
        2
      )
    );
  const sentinelConfig = join(directory, "tsconfig-sentinel.json");
  writeTsconfig(sentinelConfig, ["diagnostics-sentinel.ts"]);
  const directoryLink = process.platform === "win32" ? "junction" : "dir";
  symlinkSync(
    effectModules,
    join(temporaryRoot, "node_modules"),
    directoryLink
  );
  // Platform adapters are dependencies of the Directorate package, not the root.
  const packageModules = join(
    workspaceRoot,
    "packages/opencode-directorate/node_modules"
  );
  if (existsSync(packageModules)) {
    symlinkSync(packageModules, join(directory, "node_modules"), directoryLink);
  }

  writeFileSync(
    join(directory, "diagnostics-sentinel.ts"),
    'import { Effect } from "effect"\nEffect.succeed(1)\n'
  );
  const sentinel = await $`bun run effect-tsgo tsc --project ${sentinelConfig}`
    .cwd(workspaceRoot)
    .nothrow()
    .quiet();
  if (
    sentinel.exitCode === 0 ||
    !`${sentinel.stdout}${sentinel.stderr}`.includes("floatingEffect")
  ) {
    throw new Error(
      `typecheck-examples: Effect diagnostics are not active\n${sentinel.stdout}${sentinel.stderr}`
    );
  }
  rmSync(join(directory, "diagnostics-sentinel.ts"));
  rmSync(sentinelConfig);

  const results = await Promise.all(
    examples.map(async (example, index) => {
      const config = join(directory, `tsconfig-${index}.json`);
      writeTsconfig(
        config,
        [example.filename],
        example.allowedUnstableApis,
        example.test
      );
      return await $`bun run effect-tsgo tsc --project ${config}`
        .cwd(workspaceRoot)
        .nothrow()
        .quiet();
    })
  );
  for (const result of results) {
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    const hasDiagnostics = result.stdout.length > 0 || result.stderr.length > 0;
    if (result.exitCode !== 0 || hasDiagnostics) {
      exitCode = result.exitCode || 1;
    }
  }
  if (exitCode === 0) {
    console.log(
      `typecheck-examples: ${examples.length} isolated TypeScript example(s) compile`
    );
    const tests = examples.filter((example) => example.test);
    if (process.argv.includes("--test") && tests.length > 0) {
      const paths = tests.map((example) => `./${example.filename}`);
      const { code, failure, stderr, stdout } = await runBunTests(paths, {
        cwd: directory,
      });
      process.stdout.write(stdout);
      if (failure === undefined) {
        process.stdout.write(stderr);
      } else {
        process.stderr.write(stderr);
        console.error(`typecheck-examples: ${failure}`);
        exitCode = code || 1;
      }
    }
  }
} finally {
  rmSync(temporaryRoot, { recursive: true, force: true });
}
process.exitCode = exitCode;
