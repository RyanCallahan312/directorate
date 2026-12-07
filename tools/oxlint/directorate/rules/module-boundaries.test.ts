import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { RuleTester } from "oxlint/plugins-dev";
import type { SourceFile } from "typescript/ast";
import { API } from "typescript/sync";

import {
  classifySourceFiles,
  createModuleBoundariesRule,
  definesServiceOrLayer,
  moduleBoundariesRule,
} from "./module-boundaries.ts";
import { packageRoot } from "./source-paths.ts";

const tester = new RuleTester({
  cwd: fileURLToPath(packageRoot),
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
      errors: [
        {
          message:
            /Importer "src\/review\/bureau\.ts".*"src\/dispatch\/ports\.ts".*public entry "#dispatch\/dispatch\.ts"/u,
        },
      ],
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
      code: 'void import("#review/bureau.ts");',
      errors: [internal],
      filename: "src/ledger/add.ts",
      name: "dynamic import of cross-slice internal",
    },
    {
      code: "void import(`../review/bureau.ts`);",
      errors: [{ messageId: "crossSliceInternal", type: "TemplateLiteral" }],
      filename: "src/ledger/add.ts",
      name: "static template dynamic import of cross-slice internal",
    },
    {
      code: 'type Bureau = import("#review/bureau.ts").Bureau;',
      errors: [internal],
      filename: "src/ledger/add.ts",
      name: "TSImportType referencing cross-slice internal",
    },
    {
      code: 'type Bureau = typeof import("../review/bureau.ts");',
      errors: [internal],
      filename: "src/ledger/add.ts",
      name: "typeof TSImportType referencing cross-slice internal",
    },
    {
      code: 'import bureau = require("../review/bureau.ts");',
      errors: [internal],
      filename: "src/ledger/add.ts",
      name: "TSExternalModuleReference referencing cross-slice internal",
    },
    {
      code: 'import "#dispatch/dispatch.ts";',
      errors: [entry],
      filename: "src/ledger/add.ts",
    },
    {
      code: 'type Dispatch = typeof import("#dispatch/dispatch.ts");',
      errors: [entry],
      filename: "src/ledger/add.ts",
      name: "TSImportType referencing disallowed entry",
    },
    {
      code: 'void import("#dispatch/dispatch.ts");',
      errors: [entry],
      filename: "src/ledger/add.ts",
      name: "dynamic import of disallowed entry",
    },
    {
      code: 'import "../review/review.ts";',
      errors: [entry],
      filename: "src/seal/capture.ts",
    },
    {
      code: 'import "../seal/seal";',
      errors: [
        {
          message:
            /Importer "src\/records\/reads\.ts".*"src\/seal\/seal\.ts".*consumer-owned port.*src\/index\.ts/u,
        },
      ],
      filename: "src/records/reads.ts",
    },
    {
      code: 'export * from "../../records/records.js";',
      errors: [entry],
      filename: "src/platform/host/adapter.ts",
    },
    {
      code: 'import "./settings/settings.ts";',
      errors: [
        {
          message:
            /Importer "src\/gui\.ts".*"src\/settings\/settings\.ts".*RPC contract in "#settings\/rpc\.ts"/u,
        },
      ],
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
      "@opencode/plugin/tui",
      "node:fs",
      "fs",
      "path",
      "crypto",
      "lodash",
      "xstate",
    ].map((specifier) => ({
      code: `import "${specifier}";`,
      errors: [client],
      filename: "src/gui.ts",
      name: `gui client imports disallowed ${specifier}`,
    })),
    {
      code: 'import { Plugin } from "@opencode/plugin/tui";',
      errors: [
        {
          message:
            /Importer "src\/tui\.ts".*"@opencode\/plugin\/tui".*type-only import from "@opencode\/plugin\/tui"/u,
        },
      ],
      filename: "src/tui.ts",
      name: "tui client value import of type-only host SDK",
    },
    {
      code: 'import "@opencode/plugin/tui";',
      errors: [client],
      filename: "src/tui.ts",
      name: "tui client side-effect import of type-only host SDK",
    },
    {
      code: 'void import("@opencode/plugin/tui");',
      errors: [client],
      filename: "src/tui.ts",
      name: "tui client dynamic import of type-only host SDK",
    },
    {
      code: 'import tui = require("@opencode/plugin/tui");',
      errors: [client],
      filename: "src/tui.ts",
      name: "tui client require of type-only host SDK",
    },
    {
      code: 'import { Command } from "@opencode/plugin/gui";',
      errors: [client],
      filename: "src/tui.ts",
      name: "tui client imports gui host SDK",
    },
    {
      code: 'import type { Plugin } from "@opencode/plugin/tui";',
      errors: [client],
      filename: "src/gui.ts",
      name: "gui client type-imports tui host SDK",
    },
    {
      code: 'import type { Context } from "@opencode/plugin/gui";',
      errors: [client],
      filename: "src/rpc.ts",
      name: "rpc client type-imports gui host SDK",
    },
    {
      code: 'type Fs = typeof import("fs");',
      errors: [client],
      filename: "src/tui.ts",
      name: "tui client TSImportType of bare Node builtin",
    },
    {
      code: 'void import("node:os");',
      errors: [client],
      filename: "src/rpc.ts",
      name: "rpc client dynamic import of node:os",
    },
    {
      code: 'import "fs";',
      errors: [client],
      filename: "src/settings/configure-client.ts",
      name: "client-reachable module imports bare Node builtin",
    },
    {
      code: 'import "#settings/store.ts";',
      errors: [client],
      filename: "src/settings/configure-client.ts",
      name: "client-reachable module value-imports same-slice server module",
    },
    {
      code: 'import { Plugin } from "@opencode/plugin/gui";',
      errors: [client],
      filename: "src/settings/configure-client.ts",
      name: "shared client-reachable module imports gui-only SDK",
    },
  ],
  valid: [
    { code: 'import "./door.ts";', filename: "src/review/bureau.ts" },
    { code: 'import "../review/window.ts";', filename: "src/seal/record.ts" },
    { code: 'import "#review/window.ts";', filename: "src/seal/record.ts" },
    {
      code: 'type Window = import("#review/window.ts").Window;',
      filename: "src/seal/record.ts",
    },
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
      code: 'import { Command, Plugin } from "@opencode/plugin/gui"; import type { Context } from "@opencode/plugin/gui";',
      filename: "src/gui.ts",
    },
    {
      code: 'import type { Plugin } from "@opencode/plugin/tui"; type Ctx = import("@opencode/plugin/tui").Plugin.Context;',
      filename: "src/tui.ts",
    },
    {
      code: 'import { Effect } from "effect"; import { Schema } from "effect/Schema"; import { Rpc } from "@opencode/plugin/rpc";',
      filename: "src/tui.ts",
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

// Verify AST/import-binding classification directly against synthetic TypeScript SourceFiles.
const api = new API({ cwd: fileURLToPath(packageRoot) });

try {
  const parse = (name: string, text: string) =>
    api.createSourceFile(name, text);

  const syntheticEntries: readonly (readonly [string, string])[] = [
    [
      "review/comment-only.ts",
      `// Context.Service and Layer.effect in comments do not make this a service.
export const note = "Context.Service Layer.succeed Layer.empty";`,
    ],
    [
      "review/type-only-effect.ts",
      `import type { Context, Layer } from "effect";
export type ServiceKind = Context.Context<never>;
export type LayerKind = Layer.Layer<never>;`,
    ],
    [
      "review/shadowed-layer.ts",
      `import { Layer } from "effect";
export const shadow = (Layer: { effect: () => number }) => Layer.effect();
export const local = () => { const Layer = { succeed: () => 1 }; return Layer.succeed(); };`,
    ],
    [
      "review/aliased-service.ts",
      `import { Context as C } from "effect";
export class Aliased extends C.Service<Aliased, number>()("directorate/Aliased") {}`,
    ],
    [
      "review/subpath-service.ts",
      `import { Service as Svc } from "effect/Context";
export class Subpath extends Svc<Subpath, number>()("directorate/Subpath") {}`,
    ],
    [
      "review/namespace-layer.ts",
      `import * as E from "effect";
const L = E.Layer;
export const built = L.sync(tag, () => 1);`,
    ],
    [
      "review/subpath-layer.ts",
      `import { effect as makeLayer } from "effect/Layer";
export const built = makeLayer(tag, value);`,
    ],
    [
      "review/destructured-layer.ts",
      `import { Layer } from "effect";
const { succeed } = Layer;
export const built = succeed(tag, 1);`,
    ],
    [
      "review/empty-layer.ts",
      `import { Layer as L } from "effect";
export const built = L.empty;`,
    ],
    [
      "review/dynamic-server.ts",
      `export const load = () => import("node:fs");`,
    ],
    [
      "review/type-import-server.ts",
      `export type Stats = import("node:fs").Stats;`,
    ],
    ["review/note.mts", "export const esm = 1;"],
    ["review/note.cts", "export const cjs = 2;"],
    ["review/note.ts", 'export { hostname } from "node:os";'],
    ["review/server.mts", 'export { hostname } from "node:os";'],
    ["review/server.cts", 'export { hostname } from "node:os";'],
    [
      "tui.ts",
      `import type { Plugin } from "@opencode/plugin/tui";
import { note } from "#review/comment-only.ts";
import { esm } from "#review/note.mjs";
import { cjs } from "#review/note.cjs";
export const run = (p: Plugin.Context) => ({ cjs, esm, note, p });`,
    ],
  ];

  const handles = syntheticEntries.map(
    ([name, text]) => [name, parse(name, text)] as const
  );

  try {
    const sources = new Map<string, SourceFile>(
      handles.map(([name, handle]) => [name, handle.sourceFile])
    );

    const get = (name: string) => {
      const source = sources.get(name);
      assert.ok(source, `missing synthetic source ${name}`);

      return source;
    };

    assert.equal(definesServiceOrLayer(get("review/comment-only.ts")), false);
    assert.equal(
      definesServiceOrLayer(get("review/type-only-effect.ts")),
      false
    );
    assert.equal(definesServiceOrLayer(get("review/shadowed-layer.ts")), false);
    assert.equal(definesServiceOrLayer(get("review/aliased-service.ts")), true);
    assert.equal(definesServiceOrLayer(get("review/subpath-service.ts")), true);
    assert.equal(definesServiceOrLayer(get("review/namespace-layer.ts")), true);
    assert.equal(definesServiceOrLayer(get("review/subpath-layer.ts")), true);
    assert.equal(
      definesServiceOrLayer(get("review/destructured-layer.ts")),
      true
    );
    assert.equal(definesServiceOrLayer(get("review/empty-layer.ts")), true);

    const classified = classifySourceFiles(sources);

    assert.equal(classified.primitives.has("review/comment-only.ts"), true);
    assert.equal(classified.primitives.has("review/type-only-effect.ts"), true);
    assert.equal(classified.primitives.has("review/shadowed-layer.ts"), true);
    assert.equal(classified.primitives.has("review/aliased-service.ts"), false);
    assert.equal(classified.primitives.has("review/subpath-service.ts"), false);
    assert.equal(classified.primitives.has("review/namespace-layer.ts"), false);
    assert.equal(classified.primitives.has("review/subpath-layer.ts"), false);
    assert.equal(
      classified.primitives.has("review/destructured-layer.ts"),
      false
    );
    assert.equal(classified.primitives.has("review/empty-layer.ts"), false);
    assert.equal(classified.primitives.has("review/dynamic-server.ts"), false);
    assert.equal(
      classified.primitives.has("review/type-import-server.ts"),
      false
    );
    assert.deepEqual(
      classified.clientsReachingValue.get("review/comment-only.ts"),
      ["tui.ts"]
    );
    assert.deepEqual(classified.clientsReachingValue.get("review/note.mts"), [
      "tui.ts",
    ]);
    assert.deepEqual(classified.clientsReachingValue.get("review/note.cts"), [
      "tui.ts",
    ]);
    assert.equal(classified.clientsReachingValue.has("review/note.ts"), false);

    const syntheticRule = createModuleBoundariesRule(() => classified);

    tester.run("directorate/module-boundaries (synthetic)", syntheticRule, {
      invalid: [
        {
          code: 'import "#review/aliased-service.ts";',
          errors: [
            {
              message:
                /Importer "src\/ledger\/add\.ts".*"src\/review\/aliased-service\.ts".*primitive owned by review\/.*consumer-owned port.*composition root/u,
            },
          ],
          filename: "src/ledger/add.ts",
        },
        {
          code: 'import "#review/subpath-layer.ts";',
          errors: [internal],
          filename: "src/ledger/add.ts",
        },
        {
          code: 'import "#review/dynamic-server.ts";',
          errors: [internal],
          filename: "src/ledger/add.ts",
        },
        {
          code: 'import "fs";',
          errors: [client],
          filename: "src/review/comment-only.ts",
        },
        {
          code: 'import "#review/server.mjs";',
          errors: [{ message: /internals of "src\/review\/server\.mts"/u }],
          filename: "src/ledger/add.ts",
        },
        {
          code: 'import "#review/server.cjs";',
          errors: [{ message: /internals of "src\/review\/server\.cts"/u }],
          filename: "src/ledger/add.ts",
        },
      ],
      valid: [
        {
          code: 'import "#review/comment-only.ts";',
          filename: "src/ledger/add.ts",
        },
        {
          code: 'import "#review/shadowed-layer.ts";',
          filename: "src/ledger/add.ts",
        },
        {
          code: 'import "#review/note.mjs"; import "#review/note.cjs";',
          filename: "src/ledger/add.ts",
        },
      ],
    });
  } finally {
    for (const [, handle] of handles) {
      handle.dispose();
    }
  }
} finally {
  api.close();
}
