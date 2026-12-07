// Directorate's own Oxlint rules: the modeling rules of packages/opencode-directorate/src/AGENTS.md that a syntax tree can
// check. The root Oxlint config scopes them to the package's source and applicable tests.
import { eslintCompatPlugin } from "@oxlint/plugins";

import { moduleBoundariesRule } from "./rules/module-boundaries.ts";
import { noAgentIdInStringRule } from "./rules/no-agent-id-in-string.ts";
import { noAnonymousTableRule } from "./rules/no-anonymous-table.ts";
import { noCommentRule } from "./rules/no-comment.ts";
import { noHandwrittenObjectTypeRule } from "./rules/no-handwritten-object-type.ts";
import { noIncidentalFacadeRule } from "./rules/no-incidental-facade.ts";
import { noInlineMachineEffectRule } from "./rules/no-inline-machine-effect.ts";
import { noManualSignalRegistryRule } from "./rules/no-manual-signal-registry.ts";
import { noManualTestProcessControlRule } from "./rules/no-manual-test-process-control.ts";
import { noNameComparisonRule } from "./rules/no-name-comparison.ts";
import { noNativeWaitRule } from "./rules/no-native-wait.ts";
import { noNodeBuiltinsRule } from "./rules/no-node-builtins.ts";
import { noProcessStorageSlotRule } from "./rules/no-process-storage-slot.ts";
import { noRawTimeRule } from "./rules/no-raw-time.ts";
import { noTargetOutsideMachineRule } from "./rules/no-target-outside-machine.ts";
import { noUntypedEffectErrorRule } from "./rules/no-untyped-effect-error.ts";
import { preferEffectFnRule } from "./rules/prefer-effect-fn.ts";
import { preferEffectPlatformServiceRule } from "./rules/prefer-effect-platform-service.ts";
import { preferSourceImportsRule } from "./rules/prefer-source-imports.ts";

const directoratePlugin = eslintCompatPlugin({
  meta: { name: "directorate" },
  rules: {
    "module-boundaries": moduleBoundariesRule,
    "no-agent-id-in-string": noAgentIdInStringRule,
    "no-anonymous-table": noAnonymousTableRule,
    "no-comment": noCommentRule,
    "no-handwritten-object-type": noHandwrittenObjectTypeRule,
    "no-incidental-facade": noIncidentalFacadeRule,
    "no-inline-machine-effect": noInlineMachineEffectRule,
    "no-manual-signal-registry": noManualSignalRegistryRule,
    "no-manual-test-process-control": noManualTestProcessControlRule,
    "no-name-comparison": noNameComparisonRule,
    "no-native-wait": noNativeWaitRule,
    "no-node-builtins": noNodeBuiltinsRule,
    "no-process-storage-slot": noProcessStorageSlotRule,
    "no-raw-time": noRawTimeRule,
    "no-target-outside-machine": noTargetOutsideMachineRule,
    "no-untyped-effect-error": noUntypedEffectErrorRule,
    "prefer-effect-fn": preferEffectFnRule,
    "prefer-effect-platform-service": preferEffectPlatformServiceRule,
    "prefer-source-imports": preferSourceImportsRule,
  },
});

export default directoratePlugin;
