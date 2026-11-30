import type { ESTree, Scope, SourceCode, Variable } from "@oxlint/plugins";
import { Predicate } from "effect";

export const nameOf = (node: ESTree.Node) => {
  if (node.type === "Identifier") {
    return node.name;
  }

  if (node.type === "Literal" && Predicate.isString(node.value)) {
    return node.value;
  }
};

export const memberName = (node: ESTree.Node) =>
  node.type === "MemberExpression" &&
  (!node.computed || node.property.type === "Literal")
    ? nameOf(node.property)
    : undefined;

export const calleeName = (node: ESTree.Node) =>
  node.type === "Identifier" ? node.name : memberName(node);

export const enclosingFunction = (node: ESTree.Node) => {
  for (let { parent } = node; parent; { parent } = parent) {
    if (
      parent.type === "ArrowFunctionExpression" ||
      parent.type === "FunctionExpression" ||
      parent.type === "FunctionDeclaration"
    ) {
      return parent;
    }
  }
};

export const bindingOf = (
  source: SourceCode,
  node: ESTree.Node & { readonly name: string }
): Variable | undefined => {
  for (
    let scope: Scope | null = source.getScope(node);
    scope;
    scope = scope.upper
  ) {
    const binding = scope.set.get(node.name);

    if (binding) {
      return binding;
    }
  }
};

export const carriesValue = (parent: ESTree.Node, node: ESTree.Node) => {
  switch (parent.type) {
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSTypeAssertion":
    case "TSNonNullExpression":
    case "ParenthesizedExpression":
    case "ChainExpression": {
      return parent.expression === node;
    }

    case "ConditionalExpression": {
      return parent.consequent === node || parent.alternate === node;
    }

    case "LogicalExpression": {
      return parent.right === node || parent.operator !== "&&";
    }

    case "SequenceExpression": {
      return parent.expressions.at(-1) === node;
    }

    default: {
      return false;
    }
  }
};

export const unwrap = (node: ESTree.Node): ESTree.Node => {
  switch (node.type) {
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSTypeAssertion":
    case "TSNonNullExpression":
    case "ParenthesizedExpression":
    case "ChainExpression": {
      return unwrap(node.expression);
    }

    default: {
      return node;
    }
  }
};
