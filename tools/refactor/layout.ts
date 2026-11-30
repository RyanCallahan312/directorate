import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
  checkLayout,
  readLayout,
  renderLayout,
  scanTree,
} from "../../packages/opencode-directorate/test/architecture-graph.ts";

const main = () => {
  const { values } = parseArgs({
    options: { check: { type: "boolean" }, worktree: { type: "string" } },
  });

  const worktree =
    values.worktree ?? fileURLToPath(new URL("../..", import.meta.url));

  const packageRoot = path.resolve(worktree, "packages/opencode-directorate");

  const layout = readLayout(packageRoot);
  const document = path.join(packageRoot, "ARCHITECTURE.md");
  const markdown = readFileSync(document, "utf-8");

  const problems = checkLayout(
    scanTree(path.join(packageRoot, "src")),
    layout,
    values.check ? () => markdown : undefined
  );

  if (problems.length > 0) {
    throw new Error(problems.join("\n"));
  }

  if (!values.check) {
    const generated = renderLayout(markdown, layout);

    if (generated !== markdown) {
      writeFileSync(document, generated);
    }
  }
};

if (import.meta.main) {
  main();
}
