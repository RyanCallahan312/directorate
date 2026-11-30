import type { ESTree, SourceCode } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";
import { Predicate } from "effect";

import {
  bindingOf,
  calleeName,
  carriesValue,
  enclosingFunction,
  nameOf,
  unwrap,
} from "./syntax.ts";

const machineFactories = new Set(["createMachine", "createStateConfig"]);

const transitionFields = new Set([
  "actions",
  "context",
  "guard",
  "input",
  "reenter",
]);

const inMachineLiteral = (node: ESTree.Node) => {
  for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
    if (
      ancestor.type === "CallExpression" &&
      machineFactories.has(calleeName(ancestor.callee) ?? "")
    ) {
      const [config] = ancestor.arguments;

      if (
        config &&
        unwrap(config).type === "ObjectExpression" &&
        config.range[0] <= node.range[0] &&
        config.range[1] >= node.range[1]
      ) {
        return true;
      }
    }
  }

  return false;
};

const literalPathType = (type: ESTree.TSType): boolean =>
  (type.type === "TSLiteralType" &&
    type.literal.type === "Literal" &&
    Predicate.isString(type.literal.value)) ||
  (type.type === "TSUnionType" && type.types.some(literalPathType));

const transitionType = (type: ESTree.TSType | undefined) => {
  if (type?.type !== "TSTypeReference") {
    return false;
  }

  const { typeName } = type;

  const name = nameOf(
    typeName.type === "TSQualifiedName" ? typeName.right : typeName
  );

  return (
    name !== undefined && /Transition(?:Config|Definition|Result)$/u.test(name)
  );
};

const typedAsTransition = (object: ESTree.ObjectExpression) => {
  for (let node: ESTree.Node = object; node.parent; node = node.parent) {
    const { parent } = node;

    if (
      parent.type === "TSAsExpression" ||
      parent.type === "TSSatisfiesExpression"
    ) {
      if (transitionType(parent.typeAnnotation)) {
        return true;
      }
    } else if (
      parent.type === "VariableDeclarator" &&
      parent.id.type === "Identifier"
    ) {
      return transitionType(parent.id.typeAnnotation?.typeAnnotation);
    } else if (
      parent.type === "ReturnStatement" ||
      parent.type === "ArrowFunctionExpression"
    ) {
      return transitionType(
        enclosingFunction(node)?.returnType?.typeAnnotation
      );
    } else if (!carriesValue(parent, node)) {
      return false;
    }
  }

  return false;
};

// shortcut: use local literal and transition-type evidence, resolve call results if routing becomes opaque.
const statePath = (
  source: SourceCode,
  value: ESTree.Node,
  seen = new Set<ESTree.Node>()
): boolean => {
  const node = unwrap(value);

  if (seen.has(node)) {
    return false;
  }

  seen.add(node);

  switch (node.type) {
    case "Literal": {
      return Predicate.isString(node.value);
    }

    case "TemplateLiteral": {
      return true;
    }

    case "ConditionalExpression": {
      return (
        statePath(source, node.consequent, seen) ||
        statePath(source, node.alternate, seen)
      );
    }

    case "LogicalExpression": {
      return (
        statePath(source, node.left, seen) ||
        statePath(source, node.right, seen)
      );
    }

    case "ArrayExpression": {
      return node.elements.some(
        (item) =>
          item && item.type !== "SpreadElement" && statePath(source, item, seen)
      );
    }

    case "Identifier": {
      return (
        bindingOf(source, node)?.defs.some(({ node: def, name }) => {
          if (name.type === "Identifier" && name.typeAnnotation) {
            return literalPathType(name.typeAnnotation.typeAnnotation);
          }

          return (
            def.type === "VariableDeclarator" &&
            def.init !== null &&
            statePath(source, def.init, seen)
          );
        }) ?? false
      );
    }

    default: {
      return false;
    }
  }
};

export const noTargetOutsideMachineRule = defineRule({
  createOnce(context) {
    return {
      Property(node) {
        const { parent } = node;
        const source = context.sourceCode;

        if (
          parent.type !== "ObjectExpression" ||
          node.method ||
          node.kind !== "init" ||
          (node.computed && node.key.type !== "Literal") ||
          nameOf(node.key) !== "target" ||
          inMachineLiteral(node)
        ) {
          return;
        }

        const hasTransitionFields = parent.properties.some(
          (field) =>
            field.type === "Property" &&
            transitionFields.has(nameOf(field.key) ?? "")
        );

        if (
          hasTransitionFields ||
          typedAsTransition(parent) ||
          statePath(source, node.value)
        ) {
          context.report({ messageId: "target", node: node.key });
        }
      },
    };
  },
  meta: {
    messages: {
      target:
        "Return a domain decision and choose the transition target inside a createMachine or createStateConfig literal.",
    },
    type: "problem",
  },
});
