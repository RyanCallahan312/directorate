import { fileURLToPath } from "node:url";

import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";
import { Predicate } from "effect";

import {
  AgentIds,
  agentIdSource,
} from "../../../../packages/opencode-directorate/src/feature/agents/agent-ids.ts";

const ids = Object.values(AgentIds);
const owner = fileURLToPath(agentIdSource).replaceAll("\\", "/");

/** Ban spelling an agent id inside a string or template: every other module interpolates the Agent's `id`. */
export const noAgentIdInStringRule = defineRule({
  createOnce(context) {
    const check = (node: ESTree.Node, text: string | null) => {
      if (text === null) {
        return;
      }

      const id = ids.find((candidate) => text.includes(candidate));

      if (
        id !== undefined &&
        context.filename.replaceAll("\\", "/") !== owner
      ) {
        context.report({
          data: { id },
          messageId: "agentIdInString",
          node,
        });
      }
    };

    return {
      Literal(node) {
        if (Predicate.isString(node.value)) {
          check(node, node.value);
        }
      },
      TemplateElement(node) {
        check(node, node.value.cooked);
      },
    };
  },
  meta: {
    docs: {
      description:
        "Disallow agent ids inside strings; interpolate the Agent's id so the ids live only in their owner module.",
    },
    messages: {
      agentIdInString:
        "Agent id `{{id}}` is written inside a string. Interpolate the Agent's `id` in a template (for example `Liaison.id`) so the spelling lives only in the agent ID registry.",
    },
    type: "problem",
  },
});
