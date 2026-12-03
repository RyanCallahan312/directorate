// Every live XState machine must be registered in the event-matrix inventory.
import assert from "node:assert/strict";
import { globSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { CallExpression, Node } from "typescript/ast";
import {
  isCallExpression,
  isFunctionDeclaration,
  isIdentifier,
  isMethodSignatureDeclaration,
  isVariableDeclaration,
} from "typescript/ast/is";
import { API, SignatureKind } from "typescript/async";
import type { Signature } from "typescript/async";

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

const isXStateFactory = async (signature: Signature | undefined) => {
  const declaration = signature?.declaration;

  if (!declaration || !XSTATE_FACTORY.test(declaration.path)) {
    return false;
  }

  const origin = await declaration.resolve();
  assert.ok(origin, `TypeScript could not read ${declaration.path}`);

  return (
    (isFunctionDeclaration(origin) || isMethodSignatureDeclaration(origin)) &&
    origin.name !== undefined &&
    isIdentifier(origin.name) &&
    origin.name.text === "createMachine"
  );
};

/** Visit construction calls, regardless of where their setup or individual state configs are defined. */
const definedMachines = async (fixture?: string) => {
  const api = new API({ cwd: sourceRoot });
  const names: string[] = [];

  try {
    await using snapshot = await api.createSnapshot(
      fixture === undefined
        ? { openProjects: [projectConfig] }
        : { openFiles: [fixture] }
    );

    const project =
      fixture === undefined
        ? await snapshot.getConfiguredProject(projectConfig)
        : await snapshot.getDefaultProjectForFile(fixture);

    assert.ok(
      project,
      `TypeScript project not found for ${fixture ?? projectConfig}`
    );

    const { checker, program } = project;

    // Source diagnostics already run in the package typecheck.
    if (fixture !== undefined) {
      const [syntactic, semantic] = await Promise.all([
        program.getSyntacticDiagnostics(fixture),
        program.getSemanticDiagnostics(fixture),
      ]);

      assert.deepEqual(
        [...syntactic, ...semantic],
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

    const targets =
      fixture === undefined ? typeScriptFiles(sourceRoot) : [fixture];

    const parsedFiles = await Promise.all(
      targets.map(async (file) => {
        const parsed = await program.getSourceFile(file);
        assert.ok(parsed, `TypeScript did not parse ${file}`);

        return parsed;
      })
    );

    for (const parsed of parsedFiles) {
      visit(parsed);
    }

    // Batch callee types and examine each distinct type's overloads once. Only
    // a possible factory needs a second round trip to resolve the actual call.
    const types = await checker.getTypeAtLocation(
      calls.map(({ expression }) => expression)
    );

    const distinctTypes = new Map<number, (typeof types)[number]>();

    for (const type of types) {
      if (type !== undefined && !distinctTypes.has(type.id)) {
        distinctTypes.set(type.id, type);
      }
    }

    const candidateEntries = await Promise.all(
      [...distinctTypes.entries()].map(async ([id, type]) => {
        const sigs = await checker.getSignaturesOfType(
          type,
          SignatureKind.Call
        );

        const matches = await Promise.all(sigs.map(isXStateFactory));

        return [id, matches.some(Boolean)] as const;
      })
    );

    const candidates = new Map<number, boolean>(candidateEntries);

    const possibleCalls = calls.filter((_, index) => {
      const type = types[index];

      return type === undefined || candidates.get(type.id) === true;
    });

    const resolved = await Promise.all(
      possibleCalls.map(async (call) => ({
        call,
        matched: await isXStateFactory(
          await checker.getResolvedSignature(call)
        ),
      }))
    );

    for (const { call, matched } of resolved) {
      if (matched) {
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
    await api.close();
  }

  return names.toSorted();
};

const discoveryFixtures = fileURLToPath(
  new URL("machines/fixtures", import.meta.url)
);

test("discovery finds aliased constructors in TypeScript variants, not unrelated methods", async () => {
  const aliases = path.join(discoveryFixtures, "machine-aliases.mts");
  assert.ok(typeScriptFiles(discoveryFixtures).includes(aliases));
  assert.deepEqual(await definedMachines(aliases), [
    "aliasProbe",
    "setupAliasProbe",
  ]);
});

test("discovery rejects an unnamed machine returned by a factory", async () => {
  const factory = path.join(discoveryFixtures, "machine-factory.cts");
  assert.ok(typeScriptFiles(discoveryFixtures).includes(factory));
  await assert.rejects(() => definedMachines(factory), {
    message: /Unlisted createMachine call without a named binding/u,
  });
});

test("every machine the plugin defines is in the event matrix except pure settlement", async () => {
  assert.deepEqual(
    await definedMachines(),
    [...machines.map(({ exported }) => exported), "settlement"].toSorted()
  );
});
