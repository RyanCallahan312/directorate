import { fileURLToPath } from "node:url";

import { RuleTester } from "oxlint/plugins-dev";

import { moduleBoundariesRule } from "./module-boundaries.ts";

const tester = new RuleTester({
  cwd: fileURLToPath(
    new URL("../../../../packages/opencode-directorate/", import.meta.url)
  ),
  languageOptions: { parserOptions: { lang: "ts" } },
});

const internal = { messageId: "crossSliceInternal", type: "Literal" };
const entry = { messageId: "disallowedEntryImport", type: "Literal" };
const client = { messageId: "clientRuntimeImport", type: "Literal" };

tester.run("directorate/module-boundaries", moduleBoundariesRule, {
  invalid: [
    {
      code: 'import "../review/bureau.ts";',
      errors: [internal],
      filename: "src/ledger/add.ts",
    },
    {
      code: 'import "#review/bureau.ts";',
      errors: [internal],
      filename: "src/ledger/add.ts",
    },
    {
      code: 'import "../dispatch/ports.ts";',
      errors: [internal],
      filename: "src/review/bureau.ts",
    },
    {
      code: 'import "../review/epilogue.ts";',
      errors: [internal],
      filename: "src/dispatch/events.ts",
      name: "a dependency on a service module makes the importer non-primitive",
    },
    {
      code: 'export { SessionRouting } from "../seal/sessions.ts";',
      errors: [internal],
      filename: "src/dispatch/events.ts",
    },
    {
      code: 'export * from "../dispatch/events.ts";',
      errors: [internal],
      filename: "src/review/bureau.ts",
      name: "a server package import makes the module non-primitive",
    },
    {
      code: 'import "#dispatch/dispatch.ts";',
      errors: [entry],
      filename: "src/ledger/add.ts",
    },
    {
      code: 'import "../review/review.ts";',
      errors: [entry],
      filename: "src/seal/capture.ts",
    },
    {
      code: 'import "../seal/seal";',
      errors: [entry],
      filename: "src/records/reads.ts",
    },
    {
      code: 'export * from "../../records/records.js";',
      errors: [entry],
      filename: "src/platform/host/adapter.ts",
    },
    {
      code: 'import "./settings/settings.ts";',
      errors: [entry],
      filename: "src/gui.ts",
    },
    {
      code: 'import "#rpc.ts";',
      errors: [client],
      filename: "src/tui.ts",
    },
    {
      code: 'import "../test/fixtures.ts";',
      errors: [client],
      filename: "src/rpc.ts",
    },
    ...[
      "@xstate/effect",
      "@effect/platform-node/NodeFileSystem",
      "@effect/platform-node-shared/NodeCrypto",
      "@opencode/plugin/effect",
      "node:fs",
      "xstate",
    ].map((specifier) => ({
      code: `import "${specifier}";`,
      errors: [client],
      filename: "src/gui.ts",
      name: `client imports ${specifier}`,
    })),
  ],
  valid: [
    { code: 'import "./door.ts";', filename: "src/review/bureau.ts" },
    { code: 'import "../review/window.ts";', filename: "src/seal/record.ts" },
    { code: 'import "#review/window.ts";', filename: "src/seal/record.ts" },
    { code: 'import "../agents/agent.ts";', filename: "src/ledger/add.ts" },
    { code: 'import "../seal/seal.ts";', filename: "src/ledger/add.ts" },
    {
      code: 'import "../dispatch/dispatch.ts";',
      filename: "src/review/bureau.ts",
    },
    { code: 'import "./review/review.ts";', filename: "src/index.ts" },
    {
      code: 'import "./settings/configure-client.ts";',
      filename: "src/gui.ts",
    },
    {
      code: 'export { DirectorateRpc } from "./settings/rpc.ts";',
      filename: "src/rpc.ts",
    },
    {
      code: 'import "./exclusions.ts";',
      filename: "src/gui.ts",
    },
    {
      code: String.raw`import "..\\review\\window.ts";`,
      filename: "src/seal/record.ts",
      name: "normalize Windows module specifiers",
    },
    {
      code: 'import "../src/review/bureau.ts";',
      filename: "test/review.test.ts",
    },
  ],
});
