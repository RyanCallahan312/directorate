import { afterAll, test } from "bun:test";
// Every live XState machine must be registered in the event-matrix inventory.
import assert from "node:assert/strict";
import path from "node:path";

import type { CallExpression, Identifier, Node } from "tsrs/ast";
import {
  isCallExpression,
  isFunctionDeclaration,
  isIdentifier,
  isMethodSignatureDeclaration,
  isVariableDeclaration,
} from "tsrs/ast/is";
import { SignatureKind } from "tsrs/async";
import type { Project, Signature } from "tsrs/async";

import { relativePosix } from "./arbitraries/project-sources.ts";
import { machineContexts } from "./boundary-types.ts";
import { machines, pureMachines } from "./machines/fixtures.ts";
import { resolvedCalls } from "./port-policy.ts";
import {
  disposeSharedProjects,
  withTypeScriptProject,
} from "./typescript-project.ts";

if (process.env["DIRECTORATE_SHARED_TS_PROJECT"] === "1") {
  // This file finishes the shared compiler shard, after the codec inventory.
  afterAll(disposeSharedProjects);
}

const packageRoot = path.resolve(import.meta.dirname, "..");
const sourceRoot = path.resolve(import.meta.dirname, "../src");

const aliasFixture = path.join(
  import.meta.dirname,
  "machines/fixtures/machine-aliases.mts"
);

const typeScriptFiles = (root: string) =>
  [
    ...new Bun.Glob("**/*.{ts,mts,cts,tsx}").scanSync({
      cwd: root,
      absolute: true,
    }),
  ].toSorted();

const declarationName = async (
  signature: Signature | undefined
): Promise<Identifier | undefined> => {
  const declaration = signature?.declaration;

  if (!declaration) {
    return undefined;
  }

  const origin = await declaration.resolve();
  assert.ok(origin, `TypeScript could not read ${declaration.path}`);

  if (
    (isFunctionDeclaration(origin) || isMethodSignatureDeclaration(origin)) &&
    origin.name !== undefined &&
    isIdentifier(origin.name) &&
    origin.name.text === "createMachine"
  ) {
    return origin.name;
  }

  return undefined;
};

const visitCalls = (node: Node, calls: CallExpression[]): void => {
  if (isCallExpression(node)) {
    calls.push(node);
  }

  node.forEachChild((child) => {
    visitCalls(child, calls);
  });
};

/** The public factories' compiler symbols, resolved in the project we inspect. */
const factorySymbols = async ({ checker, program }: Project) => {
  const source = await program.getSourceFile(aliasFixture);
  assert.ok(source, `TypeScript did not parse ${aliasFixture}`);
  const calls: CallExpression[] = [];
  visitCalls(source, calls);

  const signatures = await Promise.all(
    calls.map(async (call) => await checker.getResolvedSignature(call))
  );

  const names = await Promise.all(signatures.map(declarationName));

  const symbols = await checker.getSymbolAtLocation(
    names.filter((name) => name !== undefined)
  );

  const found = new Set(
    symbols.map((symbol) => {
      assert.ok(symbol, "TypeScript did not resolve the factory symbol");

      return symbol.id;
    })
  );

  assert.ok(found.size > 0, "TypeScript did not resolve any XState factories");

  return {
    ids: found,
    files: new Set(
      signatures.flatMap((signature, index) => {
        const declaration = signature?.declaration;

        return declaration !== undefined && names[index] !== undefined
          ? [declaration.path]
          : [];
      })
    ),
  };
};

const factoryProbes = new WeakMap<Project, ReturnType<typeof factorySymbols>>();

const collectMachines = async (project: Project, fixture?: string) => {
  const definitions: { readonly name: string; readonly file: string }[] = [];
  const { checker, program } = project;
  let probes = factoryProbes.get(project);

  if (probes === undefined) {
    probes = factorySymbols(project);
    factoryProbes.set(project, probes);
  }

  const factories = await probes;

  const isXStateFactory = async (signature: Signature | undefined) => {
    const declaration = signature?.declaration;

    // Resolve only declarations in the source files identified by the public
    // probes. Their installed layout is not part of this check.
    if (declaration === undefined || !factories.files.has(declaration.path)) {
      return false;
    }

    const name = await declarationName(signature);
    const symbol = name && (await checker.getSymbolAtLocation(name));

    return symbol !== undefined && factories.ids.has(symbol.id);
  };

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
    visitCalls(parsed, calls);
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
      const sigs = await checker.getSignaturesOfType(type, SignatureKind.Call);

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
      matched: await isXStateFactory(await checker.getResolvedSignature(call)),
    }))
  );

  for (const { call, matched } of resolved) {
    if (matched) {
      const binding = call.parent;
      assert.ok(
        isVariableDeclaration(binding) && isIdentifier(binding.name),
        `Unlisted createMachine call without a named binding in ${call.getSourceFile().fileName}`
      );
      definitions.push({
        file: relativePosix(sourceRoot, call.getSourceFile().fileName),
        name: binding.name.text,
      });
    }
  }

  return definitions.toSorted((left, right) =>
    left.name.localeCompare(right.name)
  );
};

/** Visit construction calls, regardless of where their setup or individual state configs are defined. */
const definedMachines = async (fixture?: string) =>
  await withTypeScriptProject(
    packageRoot,
    async (project) => await collectMachines(project, fixture)
  );

const discoveryFixtures = path.dirname(aliasFixture);

const registered = [...machines, ...pureMachines]
  .map(({ exported }) => exported)
  .toSorted();

const assertRegistered = (found: readonly string[]) => {
  assert.deepEqual(
    found,
    registered,
    "Machine definitions must be classified in the inventory"
  );
};

test("discovery finds aliased constructors in TypeScript variants, not unrelated methods", async () => {
  assert.ok(typeScriptFiles(discoveryFixtures).includes(aliasFixture));
  const definitions = await definedMachines(aliasFixture);
  const aliases = definitions.map(({ name }) => name);
  assert.deepEqual(aliases, [
    "aliasProbe",
    "effectAliasProbe",
    "setupAliasProbe",
  ]);
  assert.throws(
    () => {
      assertRegistered([...registered, ...aliases].toSorted());
    },
    {
      message: /Machine definitions must be classified in the inventory/u,
    }
  );
});

test("discovery rejects an unnamed machine returned by a factory", async () => {
  const factory = path.join(discoveryFixtures, "machine-factory.cts");
  assert.ok(typeScriptFiles(discoveryFixtures).includes(factory));
  await assert.rejects(async () => await definedMachines(factory), {
    message: /Unlisted createMachine call without a named binding/u,
  });
});

const documentSection = async (file: string, title: string) => {
  const document = await Bun.file(path.join(packageRoot, file)).text();
  const section = document.split(`\n## ${title}\n`)[1]?.split("\n## ")[0];
  assert.ok(
    section !== undefined && section !== "",
    `Missing ${title} section in ${file}`
  );

  return section;
};

test("compiler machine definitions agree with registrations and architecture docs", async () => {
  const { found, contextSurfaces } = await withTypeScriptProject(
    packageRoot,
    async (project) => {
      const [definitions, calls] = await Promise.all([
        collectMachines(project),
        resolvedCalls(project, sourceRoot),
      ]);

      const contexts = await machineContexts(project, calls);

      return {
        found: definitions,
        contextSurfaces: contexts.map(({ name }) => name),
      };
    }
  );

  assertRegistered(found.map(({ name }) => name));
  assert.deepEqual(
    contextSurfaces.toSorted(),
    found.map(({ file }) => `${file} context`).toSorted(),
    "Each machine definition must have a context schema covered by the boundary policy"
  );
  const liveNames = new Set(machines.map(({ exported }) => exported));

  const inventory = found.map((definition) => ({
    ...definition,
    kind: liveNames.has(definition.name) ? "live" : "pure",
  }));

  const architecture = await documentSection(
    "ARCHITECTURE.md",
    "Live machines"
  );

  const liveRows = [
    ...architecture.matchAll(/^\| `(?<name>[^`]+)` \| `(?<file>[^`]+)` \|/gmu),
  ].map(([, name, file]) => ({ file, kind: "live", name }));

  const pureRows = [
    ...architecture.matchAll(
      /The `(?<name>[^`]+)` machine in `(?<file>[^`]+)` is pure/gu
    ),
  ].map(([, name, file]) => ({ file, kind: "pure", name }));

  assert.deepEqual(
    [...liveRows, ...pureRows].toSorted((left, right) =>
      (left.name ?? "").localeCompare(right.name ?? "")
    ),
    inventory,
    "Update the machine definition paths and classifications in ARCHITECTURE.md"
  );

  const guidance = await documentSection("src/AGENTS.md", "Live machines");
  const overview = guidance.trim().split("\n\n")[0] ?? "";

  const references = overview
    .matchAll(/`(?<name>\w+)`/gu)
    .map(([, name]) => name)
    .filter((name) => name !== "createMachine")
    .toArray();

  assert.deepEqual(
    references.toSorted((a, b) => (a ?? "").localeCompare(b ?? "")),
    found.map(({ name }) => name),
    "Update the machine references in the src/AGENTS.md overview"
  );
});
