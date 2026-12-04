import { fileURLToPath } from "node:url";

import { RuleTester } from "oxlint/plugins-dev";

import {
  AgentIds,
  agentIdSource,
} from "../../../../packages/opencode-directorate/src/feature/agents/agent-ids.ts";
import { noAgentIdInStringRule } from "./no-agent-id-in-string.ts";

const tester = new RuleTester({
  languageOptions: { parserOptions: { lang: "ts" } },
});

const error = { messageId: "agentIdInString" };
const owner = fileURLToPath(agentIdSource);

tester.run("directorate/no-agent-id-in-string", noAgentIdInStringRule, {
  invalid: [
    ...Object.values(AgentIds).map((id) => ({
      code: `const text = "Use ${id} for this review.";`,
      errors: [error],
      name: `registry id ${id} in a string`,
    })),
    {
      code: `const text = \`launch a new ${AgentIds.seat} for \${model}\`;`,
      errors: [error],
      name: "id in a template",
    },
    {
      code: 'const id = "directorate_liaison";',
      errors: [error],
      filename: "src/feature/agents/agent.ts",
      name: "the agent schema module is not exempt",
    },
    {
      code: 'const id = "directorate_liaison";',
      errors: [error],
      filename: "other/src/feature/agents/agent-ids.ts",
      name: "another module with the owner's name is not exempt",
    },
  ],
  valid: [
    `const text = \`Only \${Liaison.id} runs a review.\`;`,
    'const tool = "directorate_seal";',
    {
      code: `export const AgentIds = { liaison: "${AgentIds.liaison}" } as const;`,
      filename: owner,
    },
  ],
});
