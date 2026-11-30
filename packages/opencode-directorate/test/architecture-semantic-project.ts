import assert from "node:assert/strict";
import path from "node:path";

import type { Node, SourceFile } from "typescript/unstable/ast";
import { API } from "typescript/unstable/sync";
import type {
  APIOptions,
  Project,
  Symbol as TsSymbol,
} from "typescript/unstable/sync";

export const withSemanticProject = <A>(
  packageRoot: string,
  run: (project: Project) => A,
  fs?: APIOptions["fs"]
): A => {
  const api = new API(fs ? { cwd: packageRoot, fs } : { cwd: packageRoot });

  try {
    const config = path.join(packageRoot, "tsconfig.json");
    using snapshot = api.updateSnapshot({ openProjects: [config] });
    const project = snapshot.getProject(config);
    assert.ok(project, `No TypeScript project for ${config}`);

    return run(project);
  } finally {
    api.close();
  }
};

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

  return {
    file: path.relative(root, file.fileName),
    line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1,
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

    if (file.startsWith("../") || !file.endsWith(".ts")) {
      return [];
    }

    const source = project.program.getSourceFile(name);
    assert.ok(source, `No TypeScript source for ${name}`);

    return [{ nodes: [...walk(source)], source }];
  });
