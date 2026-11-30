import {
  isCallExpression,
  isClassDeclaration,
  isPropertyAccessExpression,
} from "typescript/unstable/ast";
import type { Project } from "typescript/unstable/sync";

import { locationOf } from "./architecture-semantic-project.ts";
import type { SemanticFile } from "./architecture-semantic-project.ts";

const owners = new Map([
  ["withContainment", /^seal\//u],
  ["withCustody", /^workflow\/review\/custody(?:\/|\.ts$)/u],
  ["withDispatches", /^feature\/dispatch\//u],
  ["withProtocol", /^feature\/report\//u],
  ["withShip", /^workflow\/review\/ship-link(?:\/|\.ts$)/u],
  ["withWindow", /^workflow\/review\/window(?:\/|\.ts$)/u],
]);

export const sealWrites = (
  project: Project,
  root: string,
  files: readonly SemanticFile[]
) => {
  const targets = files.flatMap(({ nodes }) =>
    nodes.flatMap((node) => (isCallExpression(node) ? [node.expression] : []))
  );

  const symbols = project.checker.getSymbolAtLocation(
    targets.map((node) => (isPropertyAccessExpression(node) ? node.name : node))
  );

  const types = project.checker.getTypeAtLocation(targets);

  return targets.flatMap((node, i) => {
    const direct = symbols[i];

    const symbol =
      direct && owners.has(direct.name) ? direct : types[i]?.getSymbol();

    if (!symbol) {
      return [];
    }

    const owner = owners.get(symbol.name);

    if (
      !owner ||
      !symbol.declarations.some((handle) => {
        if (!handle.path.endsWith("/seal/record.ts")) {
          return false;
        }

        const parent = handle.resolve()?.parent;

        return (
          parent && isClassDeclaration(parent) && parent.name?.text === "Seal"
        );
      })
    ) {
      return [];
    }

    const at = locationOf(root, node);

    return [
      {
        ...at,
        allowed: owner.test(at.file),
        operation: symbol.name,
        owner: owner.source,
      },
    ];
  });
};
