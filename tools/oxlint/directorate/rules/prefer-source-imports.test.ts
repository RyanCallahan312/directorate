import { fileURLToPath } from "node:url";

import { RuleTester } from "oxlint/plugins-dev";

import { preferSourceImportsRule } from "./prefer-source-imports.ts";
import { packageRoot } from "./source-paths.ts";

const tester = new RuleTester({
  cwd: fileURLToPath(packageRoot),
  languageOptions: { parserOptions: { lang: "ts" } },
});

const errors = [{ messageId: "sourceImport" }];

tester.run("directorate/prefer-source-imports", preferSourceImportsRule, {
  invalid: [
    {
      code: 'import { isLocked } from "../review/window.ts";',
      errors,
      filename: "src/seal/record.ts",
      output: 'import { isLocked } from "#review/window.ts";',
    },
    {
      code: "import type { Seal } from './record.ts';",
      errors,
      filename: "src/seal/content.ts",
      output: 'import type { Seal } from "#seal/record.ts";',
    },
    {
      code: 'export { DirectorateRpc } from "./settings/rpc.ts";',
      errors,
      filename: "src/rpc.ts",
      output: 'export { DirectorateRpc } from "#settings/rpc.ts";',
    },
    {
      code: 'export * from "../../window.ts";',
      errors,
      filename: "src/review/machine/region/holds.ts",
      output: 'export * from "#review/window.ts";',
    },
    {
      code: 'import "./exclusions.ts";',
      errors,
      filename: "src/index.ts",
      output: 'import "#exclusions.ts";',
    },
    {
      code: 'type Window = import("./window.ts").Window;',
      errors,
      filename: "src/review/bureau.ts",
      output: 'type Window = import("#review/window.ts").Window;',
    },
    {
      code: "void import(`../review/window.ts`);",
      errors,
      filename: "src/seal/record.ts",
      output: 'void import("#review/window.ts");',
    },
  ],
  valid: [
    { code: 'import "#review/window.ts";', filename: "src/seal/record.ts" },
    { code: 'import "effect/Schema";', filename: "src/seal/record.ts" },
    { code: 'import "../test/fixtures.ts";', filename: "src/index.ts" },
    { code: 'import "../src/index.ts";', filename: "test/harness.ts" },
    {
      code: 'void new URL("./window.ts", import.meta.url);',
      filename: "src/review/bureau.ts",
    },
    {
      code: 'void import("./window.ts?raw");',
      filename: "src/review/bureau.ts",
    },
  ],
});
