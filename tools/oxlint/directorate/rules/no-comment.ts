import { defineRule } from "@oxlint/plugins";

export const noCommentRule = defineRule({
  createOnce(context) {
    return {
      Program() {
        for (const { loc } of context.sourceCode.getAllComments()) {
          context.report({ loc, messageId: "comment" });
        }
      },
    };
  },
  meta: {
    messages: {
      comment:
        "Replace this comment with a name, a test, or documentation outside src.",
    },
    type: "problem",
  },
});
