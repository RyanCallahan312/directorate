import assert from "node:assert/strict";
import path from "node:path";

import type { Node, SourceFile } from "typescript/unstable/ast";
import type { Project, Symbol as TsSymbol } from "typescript/unstable/sync";

export const walk = function* walk(node: Node): Generator<Node> {
  yield node;
  const children: Node[] = [];
  node.forEachChild((child) => {
    children.push(child);
  });

  for (const child of children) {
    yield* walk(child);
  }
};

export const locationOf = (root: string, node: Node) => {
  const file = node.getSourceFile();
  const at = file.getLineAndCharacterOfPosition(node.getStart(file));

  return {
    column: at.character + 1,
    file: path.relative(root, file.fileName),
    line: at.line + 1,
  };
};

export const declarationIn = (symbol: TsSymbol | undefined, file: RegExp) =>
  symbol?.declarations.some((declaration) => file.test(declaration.path)) ??
  false;

export interface SemanticFile {
  readonly source: SourceFile;
  readonly nodes: readonly Node[];
}

export const semanticFiles = (project: Project, root: string): SemanticFile[] =>
  project.program.getSourceFileNames().flatMap((name) => {
    const file = path.relative(root, name);

    if (file.startsWith("../") || !/\.(?:[cm]?ts|tsx)$/u.test(file)) {
      return [];
    }

    const source = project.program.getSourceFile(name);
    assert.ok(source, `No TypeScript source for ${name}`);

    return [{ nodes: [...walk(source)], source }];
  });
