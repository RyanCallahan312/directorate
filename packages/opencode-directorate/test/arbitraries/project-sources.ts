import assert from "node:assert/strict";
import path from "node:path";

import type { Node, SourceFile } from "typescript/ast";
import type { Project } from "typescript/async";

const walk = function* walk(node: Node): Generator<Node> {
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

interface SemanticFile {
  readonly source: SourceFile;
  readonly nodes: readonly Node[];
}

export const semanticFiles = async (
  project: Project,
  root: string
): Promise<SemanticFile[]> => {
  const allNames = await project.program.getSourceFileNames();

  const names = allNames.filter((name) => {
    const file = path.relative(root, name);

    return !file.startsWith("../") && /\.(?:[cm]?ts|tsx)$/u.test(file);
  });

  return Promise.all(
    names.map(async (name) => {
      const source = await project.program.getSourceFile(name);
      assert.ok(source, `No TypeScript source for ${name}`);

      return { nodes: [...walk(source)], source };
    })
  );
};
