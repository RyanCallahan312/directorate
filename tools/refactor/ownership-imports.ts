import path from "node:path";

import { SyntaxKind } from "typescript/unstable/ast";
import type { Node, SourceFile } from "typescript/unstable/ast";
import {
  isCallExpression,
  isStringLiteralLikeNode,
  isTemplateExpression,
} from "typescript/unstable/ast/is";
import { createVirtualFileSystem } from "typescript/unstable/fs";
import { API } from "typescript/unstable/sync";

import { isModule } from "./ownership-citations.ts";

const importsOf = (file: string, source: SourceFile) => {
  const imports = source.imports
    .filter(isStringLiteralLikeNode)
    .map(({ text }) => text);

  const visit = (node: Node): void => {
    if (
      isCallExpression(node) &&
      node.expression.kind === SyntaxKind.ImportKeyword
    ) {
      const [argument] = node.arguments;

      // Reload tests vary the URL query, not the module path.
      if (
        argument &&
        isTemplateExpression(argument) &&
        argument.head.text.includes("?")
      ) {
        imports.push(argument.head.text);
      }
    }

    node.forEachChild(visit);
  };

  visit(source);

  return imports.flatMap((specifier) => {
    const [target] = specifier.split(/[?#]/u);

    return target?.startsWith(".")
      ? [path.posix.join(path.posix.dirname(file), target)]
      : [];
  });
};

export const indexImports = (
  files: readonly string[],
  read: (file: string) => string
) => {
  const cwd = path.resolve("/ownership");
  const config = path.join(cwd, "tsconfig.json");

  const paths = files.map(
    (file) =>
      [file, path.join(cwd, isModule(file) ? file : `${file}.ts`)] as const
  );

  const result = new Map<string, string[]>();

  if (paths.length === 0) {
    return result;
  }

  const fs = createVirtualFileSystem(
    Object.fromEntries([
      ...paths.map(([file, name]) => [name, read(file)]),
      [
        config,
        JSON.stringify({
          compilerOptions: {
            allowJs: true,
            noLib: true,
            noResolve: true,
            types: [],
          },
          files: paths.map(([, name]) => name),
        }),
      ],
    ])
  );

  const api = new API({ cwd, fs });

  try {
    using snapshot = api.updateSnapshot({ openProjects: [config] });
    const program = snapshot.getProject(config)?.program;

    for (const [file, name] of paths) {
      const source = program?.getSourceFile(name);

      if (!source) {
        throw new Error(`Could not parse ${file} for ownership imports.`);
      }

      result.set(file, importsOf(file, source));
    }
  } finally {
    api.close();
  }

  return result;
};
