import {
  isArrowFunction,
  isBinaryExpression,
  isBlock,
  isCallExpression,
  isIdentifier,
  isIfStatement,
  isObjectLiteralExpression,
  isPropertyAssignment,
  isVariableDeclaration,
  SyntaxKind,
} from "typescript/unstable/ast";
import type { Node } from "typescript/unstable/ast";
import type { Symbol as TsSymbol } from "typescript/unstable/sync";

import { declarationIn, walk } from "./architecture-semantic-project.ts";
import type { SemanticFile } from "./architecture-semantic-project.ts";

type SymbolOf = (node: Node) => TsSymbol | undefined;

const contextHolder = /\/workflow\/review\/inner-door\.ts$/u;
const effectModule = /\/effect\/(?:dist|src)\/effect\./iu;

const provesHolderEquality = (node: Node, symbolOf: SymbolOf) => {
  if (
    !isVariableDeclaration(node) ||
    !isIdentifier(node.name) ||
    node.name.text !== "behindInnerDoor"
  ) {
    return false;
  }

  const { initializer } = node;

  if (!initializer || !isArrowFunction(initializer)) {
    return false;
  }

  const [held] = initializer.parameters;
  const heldSymbol = held && symbolOf(held.name);

  return (
    heldSymbol !== undefined &&
    [...walk(initializer.body)].some((item) => {
      if (
        !isCallExpression(item) ||
        !declarationIn(symbolOf(item.expression), effectModule) ||
        symbolOf(item.expression)?.name !== "provideService"
      ) {
        return false;
      }

      const [service, contents] = item.arguments;

      if (
        !service ||
        symbolOf(service)?.name !== "InnerDoor" ||
        !contents ||
        !isObjectLiteralExpression(contents)
      ) {
        return false;
      }

      return contents.properties.some((property) => {
        if (
          !isPropertyAssignment(property) ||
          !isIdentifier(property.name) ||
          property.name.text !== "holds" ||
          !isArrowFunction(property.initializer)
        ) {
          return false;
        }

        const { body, parameters } = property.initializer;
        const [candidate] = parameters;

        return (
          candidate &&
          isBinaryExpression(body) &&
          body.operatorToken.kind === SyntaxKind.EqualsEqualsEqualsToken &&
          symbolOf(body.left)?.id === symbolOf(candidate.name)?.id &&
          symbolOf(body.right)?.id === heldSymbol.id
        );
      });
    })
  );
};

const commitsUnderHolder = (node: Node, symbolOf: SymbolOf) => {
  if (
    !isIfStatement(node) ||
    !isCallExpression(node.expression) ||
    !isBlock(node.thenStatement)
  ) {
    return false;
  }

  const guard = symbolOf(node.expression.expression);

  if (guard?.name !== "holds" || !declarationIn(guard, contextHolder)) {
    return false;
  }

  const [arg] = node.expression.arguments;

  if (!arg || !isIdentifier(arg) || arg.text !== "sealId") {
    return false;
  }

  const called = new Set(
    [...walk(node.thenStatement)].flatMap((item) =>
      isCallExpression(item) ? [symbolOf(item.expression)?.name] : []
    )
  );

  return called.has("stage") && called.has("commit") && !called.has("command");
};

export const hasProvenHolder = (
  files: readonly SemanticFile[],
  symbolOf: SymbolOf
) =>
  files.some(
    ({ source, nodes }) =>
      contextHolder.test(source.fileName) &&
      nodes.some((node) => provesHolderEquality(node, symbolOf))
  ) &&
  files.some(
    ({ source, nodes }) =>
      source.fileName.endsWith("/workflow/review/door-access.ts") &&
      nodes.some((node) => commitsUnderHolder(node, symbolOf))
  );
