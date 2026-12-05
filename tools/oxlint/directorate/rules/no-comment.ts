import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

/** Explicit rationale prefixes permitted on single-line comments inside src/. */
const RATIONALE_LINE = /^\s*(?:Why|Invariant|Compat|Safety):/iu;

const isAllowedComment = (comment: ESTree.Comment) =>
  comment.type === "Block"
    ? comment.value.startsWith("*")
    : RATIONALE_LINE.test(comment.value);

export const noCommentRule = defineRule({
  createOnce(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          if (!isAllowedComment(comment)) {
            context.report({ loc: comment.loc, messageId: "comment" });
          }
        }
      },
    };
  },
  meta: {
    docs: {
      description:
        "Disallow narrating prose comments in src/; allow JSDoc and concise Why/Invariant/Compat/Safety rationale comments.",
    },
    messages: {
      comment:
        "Avoid narrating comments in src/. Use a clear name or test, or explain a non-obvious constraint with JSDoc (`/** ... */`) or a `// Why:`, `// Invariant:`, `// Compat:`, or `// Safety:` comment.",
    },
    type: "problem",
  },
});
