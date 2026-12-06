import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

import { isSourcePath, localPathOf, sourcePathOf } from "./source-paths.ts";
import { moduleReferenceVisitors } from "./syntax.ts";

export const preferSourceImportsRule = defineRule({
  create(context) {
    const file = sourcePathOf(context.cwd, context.filename);

    if (!isSourcePath(file)) {
      return {};
    }

    const check = (node: ESTree.Node, specifier: string) => {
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

    return moduleReferenceVisitors(({ node, specifier }) => {
      check(node, specifier);
    });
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
