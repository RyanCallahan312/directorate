import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";
import type { SourceFile } from "typescript/ast";
import * as ast from "typescript/ast/is";
import { API } from "typescript/sync";

const packageRoot = new URL(
  "../../../../packages/opencode-directorate/",
  import.meta.url
);

const srcRoot = fileURLToPath(new URL("src/", packageRoot));

const normalizeSeparators = (filename: string) =>
  filename.replaceAll("\\", "/");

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
const clients = new Set(["gui.ts", "tui.ts", "rpc.ts"]);

const serviceDefinition =
  /\bContext\.Service\b|\bLayer\.(?:effect|effectContext|succeed|scoped|merge|mergeAll|empty|unwrap)/u;

const primitivePackage = /^(?:effect(?:\/|$)|@opencode\/plugin\/rpc$)/u;

const serverPackage =
  /^(?:node:|@effect\/platform-node|(?:@opencode\/plugin\/effect|xstate|@xstate\/effect)(?:\/|$))/u;

const relativeSpecifier = /^\.\.?(?:\/|$)/u;

const sliceOf = (file: string) => file.split("/")[0] ?? "";

const isEntry = (file: string, slice: string) =>
  file === `${slice}/${slice}.ts`;

const localTarget = (
  file: string,
  specifier: string,
  files: ReadonlySet<string>
) => {
  const target = path.posix.join(path.posix.dirname(file), specifier);
  const tsTarget = target.replace(/\.js$/u, ".ts");

  if (files.has(tsTarget)) {
    return tsTarget;
  }

  const candidates = [`${target}.ts`, path.posix.join(target, "index.ts")];

  return candidates.find((candidate) => files.has(candidate)) ?? target;
};

const sourceFiles = () =>
  new Set(
    readdirSync(srcRoot, { recursive: true, withFileTypes: true }).flatMap(
      (entry) =>
        entry.isFile() && entry.name.endsWith(".ts")
          ? [
              normalizeSeparators(
                path.relative(srcRoot, path.join(entry.parentPath, entry.name))
              ),
            ]
          : []
    )
  );

const localDependencies = (
  file: string,
  files: ReadonlySet<string>,
  statements: SourceFile["statements"]
) => {
  const dependencies: string[] = [];

  for (const statement of statements) {
    if (
      !ast.isImportDeclaration(statement) &&
      !ast.isExportDeclaration(statement)
    ) {
      continue;
    }

    const source = statement.moduleSpecifier;

    if (!source || !ast.isStringLiteral(source)) {
      continue;
    }

    const specifier = normalizeSeparators(source.text);

    if (relativeSpecifier.test(specifier)) {
      dependencies.push(localTarget(file, specifier, files));
    } else if (!primitivePackage.test(specifier)) {
      return;
    }
  }

  return dependencies;
};

const primitiveCandidates = (files: ReadonlySet<string>) => {
  const config = fileURLToPath(new URL("tsconfig.json", packageRoot));
  const api = new API({ cwd: fileURLToPath(packageRoot) });
  const candidates = new Map<string, readonly string[]>();

  try {
    using snapshot = api.createSnapshot({ openProjects: [config] });
    const project = snapshot.getConfiguredProject(config);
    assert.ok(project);

    for (const file of files) {
      if (
        isEntry(file, sliceOf(file)) ||
        (!file.includes("/") && file !== "exclusions.ts")
      ) {
        continue;
      }

      const source = project.program.getSourceFile(path.resolve(srcRoot, file));
      assert.ok(source, `Could not read Directorate source module ${file}`);

      if (!serviceDefinition.test(source.text)) {
        const dependencies = localDependencies(file, files, source.statements);

        if (dependencies) {
          candidates.set(file, dependencies);
        }
      }
    }
  } finally {
    api.close();
  }

  return candidates;
};

const classifyModules = () => {
  const files = sourceFiles();
  const candidates = primitiveCandidates(files);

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

  return { files, primitives: candidates };
};

let modules: ReturnType<typeof classifyModules> | undefined;

export const moduleBoundariesRule = defineRule({
  create(context) {
    const filename = normalizeSeparators(context.filename);

    const file = normalizeSeparators(
      path.relative(srcRoot, path.resolve(context.cwd, filename))
    );

    if (
      !file ||
      path.isAbsolute(file) ||
      file === ".." ||
      file.startsWith("../")
    ) {
      return {};
    }

    modules ??= classifyModules();

    const { files, primitives } = modules;
    const from = sliceOf(file);
    const client = clients.has(file);

    const check = (node: ESTree.StringLiteral | null) => {
      if (!node) {
        return;
      }

      const specifier = normalizeSeparators(node.value);

      if (!relativeSpecifier.test(specifier)) {
        if (client && serverPackage.test(specifier)) {
          context.report({ messageId: "clientRuntimeImport", node });
        }

        return;
      }

      const target = localTarget(file, specifier, files);
      const to = sliceOf(target);

      if (from !== to && entryDependencies.has(to)) {
        if (isEntry(target, to)) {
          if (
            !compositionRoots.has(file) &&
            !entryDependencies.get(from)?.includes(to)
          ) {
            context.report({ messageId: "disallowedEntryImport", node });
          }
        } else if (!primitives.has(target)) {
          context.report({ messageId: "crossSliceInternal", node });
        }
      } else if (client && !primitives.has(target)) {
        context.report({ messageId: "clientRuntimeImport", node });
      }
    };

    return {
      ExportAllDeclaration: (node) => check(node.source),
      ExportNamedDeclaration: (node) => check(node.source),
      ImportDeclaration: (node) => check(node.source),
    };
  },
  meta: {
    docs: {
      description:
        "Enforce Directorate slice interfaces, runtime dependency bands, and client import boundaries.",
    },
    messages: {
      clientRuntimeImport:
        "Client entrypoints may only import local primitive modules and client-safe packages.",
      crossSliceInternal:
        "Import a primitive module or the owning slice's runtime entry instead of reaching into its internals.",
      disallowedEntryImport:
        "This runtime entry is outside the allowed dependency bands for this module.",
    },
    type: "problem",
  },
});
