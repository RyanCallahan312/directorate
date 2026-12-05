import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";
import { Predicate } from "effect";

import { isSourcePath, localPathOf, sourcePathOf } from "./source-paths.ts";

export const preferSourceImportsRule = defineRule({
  create(context) {
    const file = sourcePathOf(context.cwd, context.filename);

    if (!isSourcePath(file)) {
      return {};
    }

    const check = (node: ESTree.Node, specifier: string | null | undefined) => {
      if (!specifier || /[?#]/u.test(specifier)) {
        return;
      }

      const target = localPathOf(file, specifier);

      if (target === undefined || !isSourcePath(target)) {
        return;
      }

      const alias = `#${target}`;
      context.report({
        data: { alias },
        fix: (fixer) => fixer.replaceText(node, JSON.stringify(alias)),
        messageId: "sourceImport",
        node,
      });
    };

    const checkLiteral = (node: ESTree.Node | null) => {
      if (node?.type === "Literal" && Predicate.isString(node.value)) {
        check(node, node.value);
      }
    };

    return {
      ExportAllDeclaration: (node) => checkLiteral(node.source),
      ExportNamedDeclaration: (node) => checkLiteral(node.source),
      ImportDeclaration: (node) => checkLiteral(node.source),
      ImportExpression(node) {
        const { source } = node;

        if (
          source.type === "TemplateLiteral" &&
          source.expressions.length === 0
        ) {
          check(source, source.quasis[0]?.value.cooked);
        } else {
          checkLiteral(source);
        }
      },
      TSExternalModuleReference: (node) => checkLiteral(node.expression),
      TSImportType: (node) => checkLiteral(node.source),
    };
  },
  meta: {
    docs: {
      description: "Use package-private # paths for imports within src/.",
    },
    fixable: "code",
    messages: {
      sourceImport: 'Use the source-rooted import "{{alias}}".',
    },
    type: "suggestion",
  },
});
