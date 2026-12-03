import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import type { Project } from "typescript/unstable/sync";

import { withTypeScriptProject } from "../typescript-project.ts";

const { dirname, join, relative } = path;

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
  run: (project: Project) => A
) => {
  const configPath = join(packageRoot, "tsconfig.json");

  const fixtures = Object.entries(overrides).map(
    ([file, text]) => [join(sourceRoot, file), text] as const
  );

  const newFiles = fixtures.flatMap(([file]) =>
    existsSync(file) ? [] : [relative(packageRoot, file)]
  );

  const input = new Map(
    fixtures.map(([file, text]) => [file.toLowerCase(), text])
  );

  const directories = new Set<string>();

  for (const [file] of fixtures) {
    let dir = dirname(file);

    while (dir.startsWith(sourceRoot)) {
      directories.add(dir.toLowerCase());
      dir = dirname(dir);
    }
  }

  if (newFiles.length > 0) {
    const config = readFileSync(configPath, "utf-8");
    input.set(
      configPath.toLowerCase(),
      config.replace("{", `{"files":${JSON.stringify(newFiles)},`)
    );
  }

  return withTypeScriptProject(
    packageRoot,
    (project) => {
      for (const [file, text] of fixtures) {
        assert.equal(
          project.program.getSourceFile(file)?.text,
          text,
          `Fixture not loaded: ${file}`
        );
        assert.deepEqual(
          project.program.getSyntacticDiagnostics(file),
          [],
          file
        );
        assert.deepEqual(
          project.program.getSemanticDiagnostics(file),
          [],
          file
        );
      }

      return run(project);
    },
    {
      directoryExists: (name) =>
        directories.has(name.toLowerCase()) ? true : undefined,
      fileExists: (name) => (input.has(name.toLowerCase()) ? true : undefined),
      readFile: (name) => input.get(name.toLowerCase()),
    }
  );
};
