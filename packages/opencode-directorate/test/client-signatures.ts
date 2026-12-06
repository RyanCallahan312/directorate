import assert from "node:assert/strict";
import path from "node:path";

import { isStringLiteralLikeNode } from "typescript/ast/is";
import type { Project } from "typescript/async";

import { semanticFiles } from "./arbitraries/project-sources.ts";
import { resolvedEdges } from "./architecture-graph.ts";
import { isEffectApi, xstateOrigin } from "./port-policy.ts";
import type { ResolvedCall } from "./port-policy.ts";
import { unalias, walkResolvedTypes } from "./resolved-types.ts";

const forbiddenPackage = (file: string) =>
  xstateOrigin(file) ||
  /\/node_modules\/@effect\/platform-node(?:-shared)?\//u.test(file);

const clients = ["gui.ts", "tui.ts", "rpc.ts"];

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
              .map((type) =>
                walkResolvedTypes(checker, type, label, {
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
                      !source.includes("/lib/lib.")
                    );
                  },
                })
              )
          );
        })
      );
    })
  );

  return [...violations].toSorted();
};
