import type { ESTree, SourceCode } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";

import {
  bindingOf,
  effectMember,
  globalReference,
  propertyName,
  resolvedCallback,
  resolvedValue,
  returnedExpressions,
  unwrap,
} from "./syntax.ts";

const isErrorConstructor = (source: SourceCode, node: ESTree.Node) => {
  const path = globalReference(source, node);

  return path?.length === 1 && path[0] === "Error";
};

const isNewError = (source: SourceCode, node: ESTree.Node) => {
  const value = unwrap(node);

  return (
    value.type === "NewExpression" && isErrorConstructor(source, value.callee)
  );
};

const isUntypedError = (source: SourceCode, node: ESTree.Node): boolean => {
  switch (node.type) {
    case "TSUnknownKeyword": {
      return true;
    }

    case "TSTypeReference": {
      return isErrorConstructor(source, node.typeName);
    }

    case "TSParenthesizedType": {
      return isUntypedError(source, node.typeAnnotation);
    }

    case "TSUnionType": {
      return node.types.some((type) => isUntypedError(source, type));
    }

    default: {
      return false;
    }
  }
};

const returnsCatchParameter = (
  source: SourceCode,
  value: ESTree.Node,
  parameter: ESTree.Node | undefined
) => {
  const ref = resolvedValue(source, value);

  return (
    ref?.type === "Identifier" &&
    parameter?.type === "Identifier" &&
    bindingOf(source, ref)?.defs.some((def) => def.name === parameter)
  );
};

const catchReturns = function* catchReturns(
  source: SourceCode,
  options: ESTree.ObjectExpression
) {
  for (const property of options.properties) {
    if (property.type !== "Property" || propertyName(property) !== "catch") {
      continue;
    }

    const callback = resolvedCallback(source, property.value);
    const param = callback?.params[0];

    if (callback?.body) {
      const parameter =
        param?.type === "AssignmentPattern" ? param.left : param;

      for (const returned of returnedExpressions(source, callback.body)) {
        yield { parameter, returned };
      }
    }
  }
};

const untypedBranches = function* untypedBranches(
  source: SourceCode,
  expression: ESTree.Node,
  parameter: ESTree.Node | undefined
): Generator<ESTree.Node> {
  const node = unwrap(expression);

  if (
    isNewError(source, node) ||
    returnsCatchParameter(source, node, parameter)
  ) {
    yield node;
  } else if (node.type === "ConditionalExpression") {
    yield* untypedBranches(source, node.consequent, parameter);
    yield* untypedBranches(source, node.alternate, parameter);
  }
};

const isExportedAnnotation = (source: SourceCode, annotation: ESTree.Node) => {
  for (let node = annotation; node.parent; node = node.parent) {
    const { parent } = node;

    if (
      parent.type === "ExportNamedDeclaration" ||
      parent.type === "ExportDefaultDeclaration"
    ) {
      return true;
    }

    if (
      parent.type === "BlockStatement" ||
      parent.type === "CallExpression" ||
      parent.type === "TSAsExpression" ||
      parent.type === "TSSatisfiesExpression" ||
      parent.type === "TSTypeAssertion" ||
      (parent.type === "VariableDeclarator" &&
        parent.init === node &&
        node.type !== "ArrowFunctionExpression" &&
        node.type !== "FunctionExpression")
    ) {
      return false;
    }

    if (parent.type === "Program") {
      const declared = source.getDeclaredVariables(node);

      return parent.body.some(
        (statement) =>
          statement.type === "ExportNamedDeclaration" &&
          !statement.source &&
          statement.specifiers.some((specifier) => {
            const binding =
              specifier.local.type === "Identifier" &&
              bindingOf(source, specifier.local);

            return binding && declared.includes(binding);
          })
      );
    }
  }

  return false;
};

export const noUntypedEffectErrorRule = defineRule({
  create(context) {
    const { sourceCode: source } = context;

    return {
      CallExpression(node) {
        const method = effectMember(source, node.callee);
        const [argument] = node.arguments;

        if (!argument) {
          return;
        }

        if (method === "fail" && isNewError(source, argument)) {
          context.report({ messageId: "failure", node: argument });
        }

        if (method !== "try" && method !== "tryPromise") {
          return;
        }

        const options = resolvedValue(source, argument);

        if (options?.type !== "ObjectExpression") {
          return;
        }

        for (const { parameter, returned } of catchReturns(source, options)) {
          for (const value of untypedBranches(source, returned, parameter)) {
            context.report({ messageId: "failure", node: value });
          }
        }
      },
      TSTypeReference(node) {
        const error = node.typeArguments?.params[1];

        if (
          error &&
          effectMember(source, node.typeName, true) === "Effect" &&
          isUntypedError(source, error) &&
          isExportedAnnotation(source, node)
        ) {
          context.report({ messageId: "annotation", node: error });
        }
      },
    };
  },
  meta: {
    messages: {
      annotation:
        "Give this exported Effect a typed error channel instead of Error or unknown.",
      failure:
        "Translate this failure into a typed domain error, such as a Schema.TaggedError.",
    },
    type: "problem",
  },
});
