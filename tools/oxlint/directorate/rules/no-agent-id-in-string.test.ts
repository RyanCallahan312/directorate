import { RuleTester } from "oxlint/plugins-dev";

import { noAgentIdInStringRule } from "./no-agent-id-in-string.ts";

const tester = new RuleTester({
  languageOptions: { parserOptions: { lang: "ts" } },
});

const error = { messageId: "agentIdInString" };

const ids = [
  "directorate_liaison",
  "directorate_auditor",
  "directorate_seat",
  "directorate_compliance",
];

tester.run("directorate/no-agent-id-in-string", noAgentIdInStringRule, {
  invalid: [
    ...ids.map((id) => ({
      code: `const text = "Use ${id} for this review.";`,
      errors: [error],
      name: `registry id ${id} in a string`,
    })),
    {
      code: `const text = \`launch a new directorate_seat for \${model}\`;`,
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
      filename: "src/feature/agents/agent-ids.ts",
      name: "the role registry needs no exception",
    },
  ],
  valid: [
    `const text = \`Only \${Liaison.id} runs a review.\`;`,
    'const tool = "directorate_seal";',
    {
      code: `const id = (role: string) => \`directorate_\${role}\`;`,
    },
  ],
});
