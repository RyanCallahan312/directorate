import type { ESTree, SourceCode } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";

import { bindingOf, memberName, nameOf, unwrap } from "./syntax.ts";

const timeName = /^(?:now|until|deadline)$|(?:At|Ms)$/u;

const wrappers = new Set([
  "NullOr",
  "NullishOr",
  "UndefinedOr",
  "optional",
  "optionalKey",
]);

const rawNumber = (type: ESTree.TSType): boolean =>
  type.type === "TSNumberKeyword" ||
  (type.type === "TSUnionType" && type.types.some(rawNumber));

const finiteSchema = (
  source: SourceCode,
  value: ESTree.Node,
  seen = new Set<ESTree.Node>()
): boolean => {
  const node = unwrap(value);

  if (seen.has(node)) {
    return false;
  }

  seen.add(node);

  if (node.type === "MemberExpression") {
    return (
      node.object.type === "Identifier" &&
      node.object.name === "Schema" &&
      memberName(node) === "Finite"
    );
  }

  if (node.type === "Identifier") {
    return (
      bindingOf(source, node)?.defs.some(
        ({ node: def }) =>
          def.type === "VariableDeclarator" &&
          def.init !== null &&
          finiteSchema(source, def.init, seen)
      ) ?? false
    );
  }

  if (node.type !== "CallExpression") {
    return false;
  }

  const [argument] = node.arguments;

  const name =
    memberName(node.callee) ??
    (node.callee.type === "Identifier" ? node.callee.name : "");

  return (
    wrappers.has(name) &&
    argument !== undefined &&
    argument.type !== "SpreadElement" &&
    finiteSchema(source, argument, seen)
  );
};

export const noRawTimeRule = defineRule({
  createOnce(context) {
    const checkParameters = (node: ESTree.Node) => {
      if (!("params" in node)) {
        return;
      }

      for (const param of node.params) {
        const input =
          param.type === "TSParameterProperty" ? param.parameter : param;

        const binding = input.type === "AssignmentPattern" ? input.left : input;

        if (
          binding.type === "Identifier" &&
          timeName.test(binding.name) &&
          binding.typeAnnotation &&
          rawNumber(binding.typeAnnotation.typeAnnotation)
        ) {
          context.report({ messageId: "rawTime", node: binding });
        }
      }
    };

    return {
      ArrowFunctionExpression: checkParameters,
      FunctionDeclaration: checkParameters,
      FunctionExpression: checkParameters,
      Property(node) {
        if (
          node.parent.type === "ObjectExpression" &&
          !node.method &&
          node.kind === "init" &&
          (!node.computed || node.key.type === "Literal") &&
          timeName.test(nameOf(node.key) ?? "") &&
          finiteSchema(context.sourceCode, node.value)
        ) {
          context.report({ messageId: "rawTime", node: node.key });
        }
      },
      TSCallSignatureDeclaration: checkParameters,
      TSConstructSignatureDeclaration: checkParameters,
      TSConstructorType: checkParameters,
      TSDeclareFunction: checkParameters,
      TSEmptyBodyFunctionExpression: checkParameters,
      TSFunctionType: checkParameters,
      TSMethodSignature: checkParameters,
      VariableDeclarator(node) {
        if (
          node.parent.type === "VariableDeclaration" &&
          node.parent.kind === "const" &&
          node.id.type === "Identifier" &&
          node.id.name.endsWith("_MS")
        ) {
          context.report({ messageId: "constant", node: node.id });
        }
      },
    };
  },
  meta: {
    messages: {
      constant:
        "Name the time value and use Duration instead of a _MS constant.",
      rawTime:
        "Use DateTime.Utc or Duration in memory and an encoding codec at the wire boundary.",
    },
    type: "problem",
  },
});
