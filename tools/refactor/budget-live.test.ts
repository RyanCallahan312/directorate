import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { measureBudget, observeTypeGuards } from "./budget.ts";

test("the production tree has no structural gate violations", () => {
  const { sites } = measureBudget(
    fileURLToPath(new URL("../..", import.meta.url)),
    observeTypeGuards
  );

  assert.deepEqual(
    sites.map(
      ({ observation: { file, line, column, gate, message } }) =>
        `${file}:${line}:${column}: ${gate}: ${message}`
    ),
    []
  );
});
