// Directorate's repo-specific Oxlint rules: slice module boundaries, bundled agent IDs, and XState Effect machine rules.
// Shared modeling, Effect, wait, platform, and process guardrails come from @rc312/oxlint-rules.
import { eslintCompatPlugin } from "@oxlint/plugins";

import { moduleBoundariesRule } from "./rules/module-boundaries.ts";
import { noAgentIdInStringRule } from "./rules/no-agent-id-in-string.ts";
import { noInlineMachineEffectRule } from "./rules/no-inline-machine-effect.ts";
import { noTargetOutsideMachineRule } from "./rules/no-target-outside-machine.ts";

const directoratePlugin = eslintCompatPlugin({
  meta: { name: "directorate" },
  rules: {
    "module-boundaries": moduleBoundariesRule,
    "no-agent-id-in-string": noAgentIdInStringRule,
    "no-inline-machine-effect": noInlineMachineEffectRule,
    "no-target-outside-machine": noTargetOutsideMachineRule,
  },
});

export default directoratePlugin;
