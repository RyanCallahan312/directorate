import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { Settings } from "@oxlint/plugins";
import type { Node } from "typescript/unstable/ast";
import * as ast from "typescript/unstable/ast/is";
import { API } from "typescript/unstable/sync";
import type { Project } from "typescript/unstable/sync";

const setupDeclaration =
  /\/node_modules\/xstate\/dist\/declarations\/src\/setup\.d\.ts$/u;

const sourceHash = (text: string) =>
  createHash("sha256").update(text, "utf16le").digest("hex");

const isInteger = (site: Settings[string]): site is number =>
  Number.isSafeInteger(site);

export const matchingStateConfigSites = (
  entry: Settings[string] | undefined,
  text: string
) => {
  if (
    entry instanceof Object &&
    "hash" in entry &&
    "sites" in entry &&
    entry.hash === sourceHash(text) &&
    Array.isArray(entry.sites) &&
    entry.sites.every(isInteger) &&
    entry.sites.every((site) => site >= 0 && site < text.length)
  ) {
    return entry.sites;
  }
};

const member = (node: Node) => {
  if (ast.isPropertyAccessExpression(node)) {
    return node.name;
  }

  if (
    ast.isElementAccessExpression(node) &&
    ast.isStringLiteral(node.argumentExpression)
  ) {
    return node.argumentExpression;
  }
};

export const stateConfigSites = (project: Project, files: readonly string[]) =>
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
              setupDeclaration.test(declaration)
            )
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

const nearestConfig = (filename: string) => {
  for (let dir = path.dirname(filename); ; dir = path.dirname(dir)) {
    const config = path.join(dir, "tsconfig.json");

    if (existsSync(config)) {
      return config;
    }

    if (path.dirname(dir) === dir) {
      return;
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

export const standaloneStateConfigSites = (filename: string, text: string) => {
  // Oxlint does not supply the editor's unsaved dependency buffers to JS rules.
  if (
    languageServer ||
    !path.isAbsolute(filename) ||
    !statSync(filename, { throwIfNoEntry: false })?.isFile()
  ) {
    return;
  }

  if (readFileSync(filename, "utf-8") !== text) {
    return;
  }

  const config = nearestConfig(filename);

  if (!config) {
    return;
  }

  let sites = oneShotCli ? projects.get(config) : undefined;

  if (!sites) {
    const api = new API({ cwd: path.dirname(config) });

    try {
      using snapshot = api.updateSnapshot({ openProjects: [config] });
      const project = snapshot.getProject(config);

      sites = project
        ? stateConfigSites(project, oneShotCli ? project.rootFiles : [filename])
        : {};

      if (oneShotCli) {
        projects.set(config, sites);
      }
    } finally {
      api.close();
    }
  }

  return matchingStateConfigSites(sites[realpathSync(filename)], text);
};
