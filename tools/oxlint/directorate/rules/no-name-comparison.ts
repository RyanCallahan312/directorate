import { defineRule } from "@oxlint/plugins";
import type { ESTree, SourceCode } from "@oxlint/plugins";

import {
  effectExportPath,
  enclosingFunction,
  staticStringOf,
  unwrap,
} from "./syntax.ts";

/** A word-like literal is a name: a member of some closed set. Anything else ("", "..", "/", text with spaces) is text. */
const NAME = /^[A-Za-z][A-Za-z0-9_.-]*$/u;

const EQUALITY = new Set(["===", "!==", "==", "!="]);

const isName = (node: ESTree.Node) => {
  const text = staticStringOf(node);

  return text !== undefined && NAME.test(text);
};

const predicateConstructors = new Set([
  "effect/Brand/make",
  "effect/Schema/makeFilter",
]);

const isInsideBrandDefinition = (source: SourceCode, node: ESTree.Node) => {
  const predicate = enclosingFunction(node);

  if (!predicate || predicate.type === "FunctionDeclaration") {
    return false;
  }

  let argument: ESTree.Node = predicate;

  while (argument.parent && unwrap(argument.parent) === predicate) {
    argument = argument.parent;
  }

  const call = argument.parent;

  return (
    call?.type === "CallExpression" &&
    call.arguments[0] === argument &&
    predicateConstructors.has(effectExportPath(source, call.callee) ?? "")
  );
};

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
    )
  );
};

/** Ban branching on a name by raw comparison: `x === "name"`, `case "name":`, and `["a", "b"].includes(x)`. */
export const noNameComparisonRule = defineRule({
  createOnce(context) {
    const allowed = (node: ESTree.Node) =>
      isInsideBrandDefinition(context.sourceCode, node);

    return {
      BinaryExpression(node) {
        if (
          EQUALITY.has(node.operator) &&
          (isName(node.left) || isName(node.right)) &&
          !allowed(node)
        ) {
          context.report({ messageId: "nameComparison", node });
        }
      },
      CallExpression(node) {
        if (isNameListMembership(node) && !allowed(node)) {
          context.report({ messageId: "nameComparison", node });
        }
      },
      SwitchCase(node) {
        if (node.test !== null && isName(node.test) && !allowed(node)) {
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
