import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

import type { Node } from "typescript/unstable/ast";
import * as ast from "typescript/unstable/ast/is";
import { API } from "typescript/unstable/sync";
import type { Project } from "typescript/unstable/sync";

const setupDeclaration =
  /\/node_modules\/xstate\/dist\/declarations\/src\/setup\.d\.ts$/u;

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

      return sites.length > 0 ? [[realpathSync(file), sites] as const] : [];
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

export const standaloneStateConfigSites = (filename: string) => {
  if (!path.isAbsolute(filename) || !existsSync(filename)) {
    return;
  }

  const config = nearestConfig(filename);

  if (!config) {
    return;
  }

  let sites = projects.get(config);

  if (!sites) {
    const api = new API({ cwd: path.dirname(config) });

    try {
      using snapshot = api.updateSnapshot({ openProjects: [config] });
      const project = snapshot.getProject(config);

      sites = project ? stateConfigSites(project, project.rootFiles) : {};
      projects.set(config, sites);
    } finally {
      api.close();
    }
  }

  return sites[realpathSync(filename)];
};
