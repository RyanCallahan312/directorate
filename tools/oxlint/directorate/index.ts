// Directorate's own Oxlint rules: the modeling rules of packages/opencode-directorate/src/AGENTS.md that a syntax tree can
// check. The root Oxlint config enables them for that package's src/ only.
import { eslintCompatPlugin } from "@oxlint/plugins";

import { moduleBoundariesRule } from "./rules/module-boundaries.ts";
import { noAgentIdInStringRule } from "./rules/no-agent-id-in-string.ts";
import { noAnonymousTableRule } from "./rules/no-anonymous-table.ts";
import { noCommentRule } from "./rules/no-comment.ts";
import { noHandwrittenObjectTypeRule } from "./rules/no-handwritten-object-type.ts";
import { noNameComparisonRule } from "./rules/no-name-comparison.ts";
import { noNativeWaitRule } from "./rules/no-native-wait.ts";
import { noProcessStorageSlotRule } from "./rules/no-process-storage-slot.ts";
import { noRawTimeRule } from "./rules/no-raw-time.ts";
import { noTargetOutsideMachineRule } from "./rules/no-target-outside-machine.ts";
import { preferSourceImportsRule } from "./rules/prefer-source-imports.ts";

const directoratePlugin = eslintCompatPlugin({
  meta: { name: "directorate" },
  rules: {
    "module-boundaries": moduleBoundariesRule,
    "no-agent-id-in-string": noAgentIdInStringRule,
    "no-anonymous-table": noAnonymousTableRule,
    "no-comment": noCommentRule,
    "no-handwritten-object-type": noHandwrittenObjectTypeRule,
    "no-name-comparison": noNameComparisonRule,
    "no-native-wait": noNativeWaitRule,
    "no-process-storage-slot": noProcessStorageSlotRule,
    "no-raw-time": noRawTimeRule,
    "no-target-outside-machine": noTargetOutsideMachineRule,
    "prefer-source-imports": preferSourceImportsRule,
  },
});

export default directoratePlugin;
