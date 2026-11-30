import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { observeTypeGuards, runBudget } from "./budget.ts";
import { foundationSeed } from "./foundation-seed.ts";

test("the production tree stays within the committed structural ratchet", () => {
  runBudget(
    {
      mode: "check",
      seed: foundationSeed,
      worktree: fileURLToPath(new URL("../..", import.meta.url)),
    },
    observeTypeGuards
  );
});
