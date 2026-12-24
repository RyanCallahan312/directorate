import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { Node } from "tsrs/ast";
import * as ast from "tsrs/ast/is";
import type { Project } from "tsrs/sync";

import { withLintCompiler } from "./compiler.ts";

const sourceHash = (text: string) =>
  createHash("sha256").update(text, "utf16le").digest("hex");

interface StateConfigSites {
  readonly hash: string;
  readonly sites: readonly number[];
}

const matchingStateConfigSites = (
  entry: StateConfigSites | undefined,
  text: string
) => (entry?.hash === sourceHash(text) ? entry.sites : undefined);

const member = (node: Node) => {
  if (ast.isPropertyAccessExpression(node)) {
    return node.name;
  }

  return ast.isElementAccessExpression(node) &&
    ast.isStringLiteral(node.argumentExpression)
    ? node.argumentExpression
    : undefined;
};

const stateConfigSites = (
  project: Project,
  files: readonly string[]
): Record<string, StateConfigSites> =>
  Object.fromEntries(
    files.flatMap((file) => {
      if (
        !existsSync(file) ||
        !readFileSync(file, "utf-8").includes("createStateConfig")
      ) {
        return [];
      }

      const source = project.program.getSourceFile(file);

      if (!source) {
        return [];
      }

      const names: Node[] = [];

      const visit = (node: Node): void => {
        if (ast.isCallExpression(node)) {
          const name = member(node.expression);

          if (name?.text === "createStateConfig") {
            names.push(name);
          }
        }

        node.forEachChild(visit);
      };

      visit(source);

      // Effect's setup return maps the original XState member, not a second signature.
      const sites = project.checker
        .getSymbolAtLocation(names)
        .flatMap((symbol, i) => {
          const name = names[i];

          return name &&
            symbol?.declarations.some(({ path: declaration }) =>
              declaration.endsWith(
                "/node_modules/xstate/dist/declarations/src/setup.d.ts"
              )
            ) === true
            ? [name.getStart(source)]
            : [];
        });

      return sites.length > 0
        ? [
            [
              realpathSync(file),
              { hash: sourceHash(source.text), sites },
            ] as const,
          ]
        : [];
    })
  );

const nearestConfig = (filename: string): string | undefined => {
  for (let dir = path.dirname(filename); ; dir = path.dirname(dir)) {
    const config = path.join(dir, "tsconfig.json");

    if (existsSync(config)) {
      return config;
    }

    if (path.dirname(dir) === dir) {
      return undefined;
    }
  }
};

const projects = new Map<string, ReturnType<typeof stateConfigSites>>();

const [, entry, ...args] = process.argv;
const languageServer = args.includes("--lsp");

// The installed CLI calls native lint once. LSP, fix passes, and embedded callers can reuse the plugin.
const oneShotCli =
  entry !== undefined &&
  path.basename(entry) === "oxlint" &&
  existsSync(entry) &&
  realpathSync(entry) ===
    fileURLToPath(
      new URL("bin/oxlint", import.meta.resolve("oxlint/package.json"))
    ) &&
  !languageServer &&
  !args.some((arg) => arg.startsWith("--fix"));

export const standaloneStateConfigSites = (
  filename: string,
  text: string
): readonly number[] | undefined => {
  // Oxlint does not supply the editor's unsaved dependency buffers to JS rules.
  if (
    languageServer ||
    !path.isAbsolute(filename) ||
    !(statSync(filename, { throwIfNoEntry: false })?.isFile() === true)
  ) {
    return undefined;
  }

  if (readFileSync(filename, "utf-8") !== text) {
    return undefined;
  }

  const config = nearestConfig(filename);

  if (!(config !== undefined && config !== "")) {
    return undefined;
  }

  let sites = oneShotCli ? projects.get(config) : undefined;

  if (!sites) {
    sites = withLintCompiler(path.dirname(config), (api) => {
      using snapshot = api.createSnapshot({ openProjects: [config] });
      const project = snapshot.getConfiguredProject(config);

      return project
        ? stateConfigSites(
            project,
            oneShotCli ? project.parsedCommandLine.fileNames : [filename]
          )
        : {};
    });

    if (oneShotCli) {
      projects.set(config, sites);
    }
  }

  return matchingStateConfigSites(sites[realpathSync(filename)], text);
};
