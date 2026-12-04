import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import type { Project } from "typescript/async";
import { createFileSystemLayer } from "typescript/fs";

import { withTypeScriptProject } from "../typescript-project.ts";

const { join, relative } = path;

const packageRoot = join(import.meta.dirname, "../..");
const sourceRoot = join(packageRoot, "src");

export const source = (file: string) =>
  readFileSync(join(sourceRoot, file), "utf-8");

export const substitute = (
  sourceText: string,
  before: string,
  after: string
) => {
  assert.equal(
    sourceText.split(before).length,
    2,
    `Expected one fixture anchor: ${before}`
  );

  return sourceText.replace(before, after);
};

export const withFixtures = <A>(
  overrides: Readonly<Record<string, string>>,
  run: (project: Project) => Promise<A> | A,
  options?: { readonly isolated?: boolean }
) => {
  const configPath = join(packageRoot, "tsconfig.json");

  const fixtures = Object.entries(overrides).map(
    ([file, text]) => [join(sourceRoot, file), text] as const
  );

  const checkFixtures = async (project: Project) => {
    await Promise.all(
      Object.entries(overrides).map(async ([file, text]) => {
        const sourcePath = join(sourceRoot, file);
        const sf = await project.program.getSourceFile(sourcePath);

        assert.equal(sf?.text, text, `Fixture not loaded: ${file}`);

        const [syntactic, semantic] = await Promise.all([
          project.program.getSyntacticDiagnostics(sourcePath),
          project.program.getSemanticDiagnostics(sourcePath),
        ]);

        assert.deepEqual(syntactic, [], file);
        assert.deepEqual(semantic, [], file);
      })
    );

    return run(project);
  };

  if (options?.isolated) {
    const roots = fixtures.map(([file]) => relative(packageRoot, file));
    fixtures.push([
      configPath,
      JSON.stringify({
        ...JSON.parse(readFileSync(configPath, "utf-8")),
        files: roots,
        include: [],
      }),
    ]);

    return withTypeScriptProject(
      packageRoot,
      (project) => {
        assert.deepEqual(
          project.parsedCommandLine.fileNames
            .map((file) => relative(packageRoot, file))
            .toSorted(),
          roots.toSorted(),
          "Only overrides should be TypeScript fixture roots"
        );

        return checkFixtures(project);
      },
      createFileSystemLayer(fixtures)
    );
  }

  const newFiles = fixtures.flatMap(([file]) =>
    existsSync(file) ? [] : [relative(packageRoot, file)]
  );

  if (newFiles.length > 0) {
    const config = readFileSync(configPath, "utf-8");
    fixtures.push([
      configPath,
      config.replace("{", `{"files":${JSON.stringify(newFiles)},`),
    ]);
  }

  return withTypeScriptProject(
    packageRoot,
    checkFixtures,
    createFileSystemLayer(fixtures)
  );
};
