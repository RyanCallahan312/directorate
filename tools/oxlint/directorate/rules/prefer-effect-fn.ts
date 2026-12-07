import type { ESTree, SourceCode } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";

import { bindingOf, effectMember, syntaxChildren, unwrap } from "./syntax.ts";

type Wrapper = ESTree.ArrowFunctionExpression | ESTree.Function;

const isNamedWrapper = (node: Wrapper) => {
  if (node.type === "FunctionDeclaration") {
    return node.id && node.parent.type !== "MethodDefinition";
  }

  const { parent } = node;

  return (
    (parent.type === "VariableDeclarator" && parent.id.type === "Identifier") ||
    (node.type === "FunctionExpression" &&
      node.id &&
      parent.type !== "Property" &&
      parent.type !== "MethodDefinition" &&
      parent.type !== "CallExpression" &&
      parent.type !== "NewExpression")
  );
};

const singleReturn = (body: ESTree.Node) => {
  if (body.type !== "BlockStatement") {
    return body;
  }

  const [statement] = body.body;

  if (body.body.length === 1 && statement?.type === "ReturnStatement") {
    return statement.argument;
  }
};

const isOverloadImplementation = (source: SourceCode, node: Wrapper) =>
  node.type === "FunctionDeclaration" &&
  node.id &&
  bindingOf(source, node.id)?.defs.some(
    (def) => def.node.type === "TSDeclareFunction"
  );

const generatorOf = (node: ESTree.CallExpression) => {
  const [argument] = node.arguments;
  const generator = argument && unwrap(argument);

  if (
    node.arguments.length === 1 &&
    generator?.type === "FunctionExpression" &&
    generator.generator &&
    !generator.async
  ) {
    return generator;
  }
};

const canMoveIntoGenerator = (
  source: SourceCode,
  node: ESTree.Node,
  names: ReadonlySet<string>
): boolean =>
  node.type !== "ThisExpression" &&
  node.type !== "Super" &&
  node.type !== "MetaProperty" &&
  !(node.type === "Identifier" && names.has(node.name)) &&
  Iterator.from(syntaxChildren(source, node)).every((child) =>
    canMoveIntoGenerator(source, child, names)
  );

const replacement = (
  source: SourceCode,
  wrapper: Wrapper,
  call: ESTree.CallExpression,
  generator: ESTree.Function
) => {
  const { parent } = wrapper;
  const { callee } = call;
  const { body } = generator;

  if (
    wrapper.type !== "ArrowFunctionExpression" ||
    wrapper.returnType ||
    wrapper.typeParameters ||
    parent.type !== "VariableDeclarator" ||
    parent.id.type !== "Identifier" ||
    parent.id.typeAnnotation ||
    callee.type !== "MemberExpression" ||
    callee.optional ||
    call.optional ||
    call.typeArguments ||
    generator.params.length > 0 ||
    generator.typeParameters ||
    generator.returnType ||
    !wrapper.params.every((param) => param.type === "Identifier") ||
    source
      .getDeclaredVariables(wrapper)
      .some((binding) =>
        binding.references.some(
          (reference) => reference.isWrite() && !reference.init
        )
      ) ||
    !body
  ) {
    return;
  }

  const unsafeNames = new Set(["arguments", "eval", parent.id.name]);

  if (generator.id) {
    unsafeNames.add(generator.id.name);
  }

  if (!canMoveIntoGenerator(source, body, unsafeNames)) {
    return;
  }

  if (
    source
      .getCommentsInside(wrapper)
      .some(
        (comment) =>
          comment.range[0] < body.range[0] || comment.range[1] > body.range[1]
      )
  ) {
    return;
  }

  const params = wrapper.params
    .map((param) => source.getText(param))
    .join(", ");

  return `${source.getText(callee.object)}.fnUntraced(function*(${params}) ${source.getText(body)})`;
};

export const preferEffectFnRule = defineRule({
  create(context) {
    const { sourceCode: source } = context;

    const check = (node: Wrapper) => {
      if (
        !node.body ||
        !isNamedWrapper(node) ||
        node.async ||
        (node.type !== "ArrowFunctionExpression" && node.generator) ||
        isOverloadImplementation(source, node)
      ) {
        return;
      }

      const expression = singleReturn(node.body);
      const call = expression && unwrap(expression);

      if (
        call?.type !== "CallExpression" ||
        effectMember(source, call.callee) !== "gen" ||
        (node.params.length === 0 &&
          (node.typeParameters || call.typeArguments))
      ) {
        return;
      }

      const generator = generatorOf(call);

      if (
        !generator ||
        (node.params.length === 0 && generator.typeParameters)
      ) {
        return;
      }

      const text = replacement(source, node, call, generator);

      if (text === undefined) {
        context.report({ messageId: "wrapper", node });
      } else {
        context.report({
          messageId: "wrapper",
          node,
          suggest: [
            {
              fix: (fixer) => fixer.replaceText(node, text),
              messageId: "convert",
            },
          ],
        });
      }
    };

    return {
      ArrowFunctionExpression: check,
      FunctionDeclaration: check,
      FunctionExpression: check,
    };
  },
  meta: {
    hasSuggestions: true,
    messages: {
      convert: "Replace this wrapper with Effect.fnUntraced.",
      wrapper:
        "Define this reusable Effect operation with Effect.fnUntraced or traced Effect.fn.",
    },
    type: "suggestion",
  },
});
