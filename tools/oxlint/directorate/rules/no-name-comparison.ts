import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";
import { Predicate } from "effect";

/** A word-like literal is a name: a member of some closed set. Anything else ("", "..", "/", text with spaces) is text. */
const NAME = /^[A-Za-z][A-Za-z0-9_.-]*$/u;

const EQUALITY = new Set(["===", "!==", "==", "!="]);

/** The string a literal or an expression-free template spells, if the node is one. */
const spelled = (node: ESTree.Node) => {
  if (node.type === "Literal") {
    return Predicate.isString(node.value) ? node.value : undefined;
  }

  return node.type === "TemplateLiteral" && node.expressions.length === 0
    ? (node.quasis[0]?.value.cooked ?? undefined)
    : undefined;
};

const isName = (node: ESTree.Node) => {
  const text = spelled(node);

  return text !== undefined && NAME.test(text);
};

const isBrandOrFilterCall = (node: ESTree.CallExpression) => {
  const { callee } = node;

  if (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.property.type === "Identifier" &&
    callee.object.type === "Identifier"
  ) {
    return (
      (callee.object.name === "Brand" && callee.property.name === "make") ||
      (callee.object.name === "Schema" && callee.property.name === "makeFilter")
    );
  }

  return callee.type === "Identifier" && callee.name === "makeFilter";
};

/** Allow literal comparisons inside a brand constructor (`Brand.make`) or schema filter (`Schema.makeFilter`) predicate. */
const isInsideBrandDefinition = (node: ESTree.Node | null): boolean => {
  let current = node;

  while (current !== null) {
    if (
      (current.type === "ArrowFunctionExpression" ||
        current.type === "FunctionExpression") &&
      current.parent?.type === "CallExpression" &&
      isBrandOrFilterCall(current.parent)
    ) {
      return true;
    }

    current = current.parent;
  }

  return false;
};

const isNameEquality = (node: ESTree.BinaryExpression) =>
  EQUALITY.has(node.operator) &&
  (isName(node.left) || isName(node.right)) &&
  !isInsideBrandDefinition(node);

const isNameListMembership = (node: ESTree.CallExpression) => {
  const { callee } = node;

  return (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.property.type === "Identifier" &&
    callee.property.name === "includes" &&
    callee.object.type === "ArrayExpression" &&
    callee.object.elements.length > 0 &&
    callee.object.elements.every(
      (element) => element !== null && isName(element)
    ) &&
    !isInsideBrandDefinition(node)
  );
};

/** Ban branching on a name by raw comparison: `x === "name"`, `case "name":`, and `["a", "b"].includes(x)`. */
export const noNameComparisonRule = defineRule({
  createOnce(context) {
    return {
      BinaryExpression(node) {
        if (isNameEquality(node)) {
          context.report({ messageId: "nameComparison", node });
        }
      },
      CallExpression(node) {
        if (isNameListMembership(node)) {
          context.report({ messageId: "nameComparison", node });
        }
      },
      SwitchCase(node) {
        if (
          node.test !== null &&
          isName(node.test) &&
          !isInsideBrandDefinition(node)
        ) {
          context.report({ messageId: "nameComparison", node: node.test });
        }
      },
    };
  },
  meta: {
    docs: {
      description:
        "Disallow comparing a value with a name literal; use an Effect branded type, owner predicate, exhaustive Match, or total Schema.Record.",
    },
    messages: {
      nameComparison:
        'A name is compared as a raw string. Give it a branded owner instead: a branded `Schema.Literals([...]).pipe(Schema.brand("..."))` or `Brand.make` constructor (checked via `.is` / `Schema.is`), a getter on the owning class, an exhaustive `Match`, or a total `Schema.Record(...).make` table. Plain text ("", "..", a path separator) may be compared directly.',
    },
    type: "problem",
  },
});
