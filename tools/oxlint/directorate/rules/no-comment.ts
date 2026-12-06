import { defineRule } from "@oxlint/plugins";

const rationalePrefix = /^\s*(?:Why|Invariant|Compat|Safety):/iu;

export const noCommentRule = defineRule({
  createOnce(context) {
    return {
      Program() {
        let rationaleEnd = 0;

        for (const comment of context.sourceCode.getAllComments()) {
          const { line, column } = comment.loc.start;
          const prefix = rationalePrefix.exec(comment.value);

          const standalone =
            context.sourceCode.lines[line - 1]?.slice(0, column).trim() === "";

          const rationale =
            comment.type === "Line" &&
            (prefix
              ? comment.value.slice(prefix[0].length).trim() !== ""
              : rationaleEnd > 0 &&
                line === rationaleEnd + 1 &&
                standalone &&
                comment.value.trim() !== "");

          rationaleEnd = rationale ? comment.loc.end.line : 0;

          if (
            !rationale &&
            !(comment.type === "Block" && comment.value.startsWith("*"))
          ) {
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
