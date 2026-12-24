import assert from "node:assert/strict";
import path from "node:path";

import { isStringLiteralLikeNode } from "tsrs/ast/is";
import type { Project } from "tsrs/async";

import { semanticFiles } from "./arbitraries/project-sources.ts";
import { resolvedEdges } from "./architecture-graph.ts";
import { isEffectApi, xstateOrigin } from "./port-policy.ts";
import type { ResolvedCall } from "./port-policy.ts";
import {
  standardLibrary,
  unalias,
  walkResolvedTypes,
} from "./resolved-types.ts";

const forbiddenPackage = (file: string) =>
  xstateOrigin(file) ||
  /\/node_modules\/@effect\/platform-node(?:-shared)?\//u.test(file);

const clients = ["gui.ts", "tui.ts", "rpc.ts"];

/** Consumer code compiled and executed from the fresh tarball installation. */
export const artifactMigrationWitness = (name: string) => `
import assert from "node:assert/strict";
import type { Rpc } from "@opencode/plugin/rpc";
import * as root from "${name}";
import * as rpc from "${name}/rpc";

export type ServerPlugin = typeof root.default;
type Methods = typeof rpc.DirectorateRpc.methods;
type SettingsView = Rpc.Output<Methods["settings"]["output"]>;
type WriteResult = Rpc.Output<Methods["write"]["output"]>;

const settings: SettingsView = {
  effective: "release witness", files: {}, global: {}, models: [], project: {},
};
const saved: WriteResult = { effective: "release witness", path: "directorate.json", removed: false };
assert.deepEqual(Object.keys(root), ["default"]);
assert.equal(root.default.id, "directorate");
assert.equal(typeof root.default.effect, "function");
assert.deepEqual(Object.keys(rpc), ["DirectorateRpc"]);
assert.deepEqual(await rpc.DirectorateRpc.methods.settings.output["~standard"].validate(settings), { value: settings });
assert.deepEqual(await rpc.DirectorateRpc.methods.write.output["~standard"].validate(saved), { value: saved });
console.log("artifact entrypoints and migrations verified");
`;

/** The client bundles are host-loadable values with no declaration exports. */
export const artifactClientBundleWitness = (name: string) => `
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { loadDesktopBundle } from "./gui-bundle.ts";
import tui from "${name}/tui";
/** @typedef {typeof import("${name}/gui-experimental")} DesktopModule */
const guiBundle = new URL(import.meta.resolve("${name}/gui-experimental"));
const gui = await loadDesktopBundle(await readFile(guiBundle, "utf-8"));
assert.equal(typeof tui.setup, "function");
assert.equal(typeof gui.setup, "function");
console.log("artifact client bundle entrypoints verified");
`;

export const retiredArtifactImports = (name: string) => [
  `export { platformLayer } from "${name}";`,
  `export type { Platform } from "${name}";`,
  `export type { SettingsView } from "${name}/rpc";`,
  `export type { WriteResult } from "${name}/rpc";`,
];

const serverSpecifier =
  /^(?:node:|xstate(?:\/|$)|@xstate\/|@effect\/platform-node|@opencode\/plugin\/effect(?:\/|$))/u;

const serverModules = async (
  project: Project,
  root: string,
  calls: readonly ResolvedCall[]
) => {
  const runtime = new Set(["index.ts", "composition.ts"]);

  for (const { source } of await semanticFiles(project, root)) {
    if (
      source.imports.some(
        (node) =>
          isStringLiteralLikeNode(node) && serverSpecifier.test(node.text)
      )
    ) {
      runtime.add(path.relative(root, source.fileName));
    }
  }

  for (const { api, file } of calls) {
    if (
      isEffectApi(api, "Context", ["Service", "Reference"]) ||
      api.declarations.some(
        ({ path: origin }) =>
          forbiddenPackage(origin) ||
          origin.toLowerCase().includes("/node_modules/effect/dist/layer.")
      )
    ) {
      runtime.add(file);
    }
  }

  const graph = await resolvedEdges(project, root);
  const edges = graph.filter(({ kind }) => kind !== "type");
  let count: number;

  do {
    count = runtime.size;

    for (const { from, to } of edges) {
      if (runtime.has(to)) {
        runtime.add(from);
      }
    }
  } while (runtime.size !== count);

  return runtime;
};

export const clientSignatureViolations = async (
  project: Project,
  root: string,
  calls: readonly ResolvedCall[],
  entries: readonly string[] = clients
) => {
  const { checker } = project;
  const server = await serverModules(project, root, calls);

  const canonical = (file: string) =>
    project.program.getCanonicalFileName(file);

  const entryNames = new Set(entries);

  const serverPaths = new Map(
    server
      .values()
      .filter((file) => !entryNames.has(file))
      .map((file) => [canonical(path.join(root, file)), file] as const)
  );

  const violations = new Set<string>();

  const classify = (origin: string) => {
    if (forbiddenPackage(origin)) {
      return origin.split("/node_modules/").at(-1);
    }

    return serverPaths.get(canonical(origin));
  };

  await Promise.all(
    entries.map(async (file) => {
      const module = await checker.getSymbolOfSourceFile(path.join(root, file));
      assert.ok(module, `Missing client entry ${file}`);

      const exports = await checker.getExportsOfModule(module);
      await Promise.all(
        exports.map(async (exported) => {
          const symbol = await unalias(checker, exported);
          const label = `${file}:${exported.name}`;
          const origin = symbol.declarations[0]?.path ?? "";
          const forbidden = classify(origin);

          if (
            forbidden !== undefined &&
            canonical(origin) !== canonical(path.join(root, file))
          ) {
            violations.add(`${label} exposes server type from ${forbidden}`);
          }

          const types = await Promise.all([
            checker.getTypeOfSymbol(symbol),
            checker.getDeclaredTypeOfSymbol(symbol),
          ]);

          await Promise.all(
            types
              .filter((type) => !type.isErrorType())
              .map(async (type) => {
                await walkResolvedTypes(checker, type, label, {
                  inspect({ aliasOrigin, origin: source, trail }) {
                    const leak =
                      classify(source) ??
                      (aliasOrigin === undefined
                        ? undefined
                        : classify(aliasOrigin));

                    if (leak !== undefined) {
                      violations.add(
                        `${trail} exposes server type from ${leak}`
                      );

                      return false;
                    }

                    // TS, Effect and host SDK types are already public contracts; still
                    // inspect their generic arguments and local structural instantiations.
                    return (
                      !source.includes("/node_modules/") &&
                      !standardLibrary(source)
                    );
                  },
                });
              })
          );
        })
      );
    })
  );

  return [...violations].toSorted();
};
