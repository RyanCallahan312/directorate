// Every live XState machine must be registered in the event-matrix inventory.
import assert from "node:assert/strict";
import { globSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { CallExpression, Node } from "typescript/unstable/ast";
import {
  isCallExpression,
  isFunctionDeclaration,
  isIdentifier,
  isMethodSignatureDeclaration,
  isVariableDeclaration,
} from "typescript/unstable/ast/is";
import { API, SignatureKind } from "typescript/unstable/sync";
import type { Signature } from "typescript/unstable/sync";

import { machines } from "./machines/fixtures.ts";

const projectConfig = fileURLToPath(
  new URL("../tsconfig.json", import.meta.url)
);

const sourceRoot = fileURLToPath(new URL("../src", import.meta.url));

const typeScriptFiles = (root: string) =>
  globSync(["**/*.ts", "**/*.mts", "**/*.cts", "**/*.tsx"], { cwd: root }).map(
    (file) => path.join(root, file)
  );

// Both setup() and setupEffect() expose the factory declared by XState's SetupReturn.
const XSTATE_FACTORY =
  /\/node_modules\/xstate\/dist\/declarations\/src\/(?:createMachine|setup)\.d\.ts$/iu;

const isXStateFactory = (signature: Signature | undefined) => {
  const declaration = signature?.declaration;

  if (!declaration || !XSTATE_FACTORY.test(declaration.path)) {
    return false;
  }

  const origin = declaration.resolve();
  assert.ok(origin, `TypeScript could not read ${declaration.path}`);

  return (
    (isFunctionDeclaration(origin) || isMethodSignatureDeclaration(origin)) &&
    origin.name !== undefined &&
    isIdentifier(origin.name) &&
    origin.name.text === "createMachine"
  );
};

/** Visit construction calls, regardless of where their setup or individual state configs are defined. */
const definedMachines = (fixture?: string) => {
  const api = new API({ cwd: sourceRoot });
  const names: string[] = [];

  try {
    using snapshot = api.updateSnapshot(
      fixture === undefined
        ? { openProjects: [projectConfig] }
        : { openFiles: [fixture] }
    );

    const project =
      fixture === undefined
        ? snapshot.getProject(projectConfig)
        : snapshot.getDefaultProjectForFile(fixture);

    assert.ok(
      project,
      `TypeScript project not found for ${fixture ?? projectConfig}`
    );

    const { checker, program } = project;

    // Source diagnostics already run in the package typecheck.
    if (fixture !== undefined) {
      assert.deepEqual(
        [
          ...program.getSyntacticDiagnostics(fixture),
          ...program.getSemanticDiagnostics(fixture),
        ],
        [],
        `TypeScript could not check ${fixture}`
      );
    }

    const calls: CallExpression[] = [];

    const visit = (node: Node): void => {
      if (isCallExpression(node)) {
        calls.push(node);
      }

      node.forEachChild(visit);
    };

    for (const file of fixture === undefined
      ? typeScriptFiles(sourceRoot)
      : [fixture]) {
      const parsed = program.getSourceFile(file);
      assert.ok(parsed, `TypeScript did not parse ${file}`);
      visit(parsed);
    }

    // Batch callee types and examine each distinct type's overloads once. Only
    // a possible factory needs a second round trip to resolve the actual call.
    const types = checker.getTypeAtLocation(
      calls.map(({ expression }) => expression)
    );

    const candidates = new Map<number, boolean>();

    for (const [index, call] of calls.entries()) {
      const type = types[index];
      let candidate = type === undefined ? true : candidates.get(type.id);

      if (type !== undefined && candidate === undefined) {
        candidate = checker
          .getSignaturesOfType(type, SignatureKind.Call)
          .some(isXStateFactory);
        candidates.set(type.id, candidate);
      }

      if (candidate && isXStateFactory(checker.getResolvedSignature(call))) {
        const binding = call.parent;
        assert.ok(
          binding &&
            isVariableDeclaration(binding) &&
            isIdentifier(binding.name),
          `Unlisted createMachine call without a named binding in ${call.getSourceFile().fileName}`
        );
        names.push(binding.name.text);
      }
    }
  } finally {
    api.close();
  }

  return names.toSorted();
};

const discoveryFixtures = fileURLToPath(
  new URL("machines/fixtures", import.meta.url)
);

test("discovery finds aliased constructors in TypeScript variants, not unrelated methods", () => {
  const aliases = path.join(discoveryFixtures, "machine-aliases.mts");
  assert.ok(typeScriptFiles(discoveryFixtures).includes(aliases));
  assert.deepEqual(definedMachines(aliases), ["aliasProbe", "setupAliasProbe"]);
});

test("discovery rejects an unnamed machine returned by a factory", () => {
  const factory = path.join(discoveryFixtures, "machine-factory.cts");
  assert.ok(typeScriptFiles(discoveryFixtures).includes(factory));
  assert.throws(() => definedMachines(factory), {
    message: /Unlisted createMachine call without a named binding/u,
  });
});

test("every machine the plugin defines is in the event matrix except pure settlement", () => {
  assert.deepEqual(
    definedMachines(),
    [...machines.map(({ exported }) => exported), "settlement"].toSorted()
  );
});
