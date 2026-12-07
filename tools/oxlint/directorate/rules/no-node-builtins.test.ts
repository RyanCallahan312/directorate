import { fileURLToPath } from "node:url";

import { RuleTester } from "oxlint/plugins-dev";

import { noNodeBuiltinsRule } from "./no-node-builtins.ts";

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));

const tester = new RuleTester({
  cwd: repoRoot,
  languageOptions: { parserOptions: { lang: "ts" } },
});

const fsError = { messageId: "fs" };
const pathError = { messageId: "path" };
const osError = { messageId: "os" };
const childProcessError = { messageId: "childProcess" };
const urlError = { messageId: "url" };
const cryptoError = { messageId: "crypto" };
const genericError = { messageId: "generic" };
const disallowedMemberError = { messageId: "disallowedMember" };

const srcFile = "packages/opencode-directorate/src/example.ts";
const testFile = "packages/opencode-directorate/test/example.test.ts";

tester.run("directorate/no-node-builtins", noNodeBuiltinsRule, {
  invalid: [
    {
      code: 'import { readFileSync } from "node:fs";',
      errors: [fsError],
      filename: srcFile,
      name: "prefixed node:fs import",
    },
    {
      code: 'import { readFile } from "node:fs/promises";',
      errors: [fsError],
      filename: srcFile,
      name: "prefixed node:fs/promises subpath import",
    },
    {
      code: 'import { readFile } from "fs/promises";',
      errors: [fsError],
      filename: srcFile,
      name: "bare fs/promises subpath import",
    },
    {
      code: 'import path from "path/posix";',
      errors: [pathError],
      filename: srcFile,
      name: "bare path/posix subpath import",
    },
    {
      code: 'import { tmpdir } from "os";',
      errors: [osError],
      filename: srcFile,
      name: "bare os import",
    },
    {
      code: 'import { spawnSync } from "child_process";',
      errors: [childProcessError],
      filename: srcFile,
      name: "bare child_process import",
    },
    {
      code: 'import { fileURLToPath } from "node:url";',
      errors: [urlError],
      filename: srcFile,
      name: "prefixed node:url import",
    },
    {
      code: 'import { createHash } from "crypto";',
      errors: [cryptoError],
      filename: srcFile,
      name: "bare crypto import",
    },
    {
      code: 'import { test } from "node:test";',
      errors: [genericError],
      filename: srcFile,
      name: "prefixed node:test import",
    },
    {
      code: 'import { setTimeout } from "node:timers/promises";',
      errors: [genericError],
      filename: srcFile,
      name: "prefixed node:timers/promises import",
    },
    {
      code: 'import assert from "node:assert/strict";',
      errors: [genericError],
      filename: srcFile,
      name: "node:assert/strict outside test/**",
    },
    {
      code: 'import type { Stats } from "node:fs";',
      errors: [fsError],
      filename: srcFile,
      name: "import type from node:fs",
    },
    {
      code: 'import { type Stats } from "node:fs";',
      errors: [fsError],
      filename: srcFile,
      name: "inline type specifier import from node:fs",
    },
    {
      code: 'export { readFileSync } from "node:fs";',
      errors: [fsError],
      filename: srcFile,
      name: "named re-export from node:fs",
    },
    {
      code: 'export * from "node:path";',
      errors: [pathError],
      filename: srcFile,
      name: "namespace re-export from node:path",
    },
    {
      code: 'export type { Stats } from "node:fs";',
      errors: [fsError],
      filename: srcFile,
      name: "type re-export from node:fs",
    },
    {
      code: 'const fs = await import("node:fs"); const p = await import(`path`);',
      errors: [fsError, pathError],
      filename: srcFile,
      name: "literal dynamic import of node:fs and bare path",
    },
    {
      code: 'type Stats = import("node:fs").Stats;',
      errors: [fsError],
      filename: srcFile,
      name: "TSImportType referencing node:fs",
    },
    {
      code: 'import fs = require("node:fs");',
      errors: [fsError],
      filename: srcFile,
      name: "TSExternalModuleReference referencing node:fs",
    },
    {
      code: 'const fs = require("node:fs"); const cp = globalThis.require("child_process");',
      errors: [fsError, childProcessError],
      filename: srcFile,
      name: "literal global require calls",
    },
    {
      code: 'const fs = process.getBuiltinModule("node:fs"); const c = globalThis.process.getBuiltinModule("crypto");',
      errors: [fsError, cryptoError],
      filename: srcFile,
      name: "direct process.getBuiltinModule calls",
    },
    {
      code: 'const load = process.getBuiltinModule; const u = load("node:url");',
      errors: [urlError],
      filename: srcFile,
      name: "aliased process.getBuiltinModule call",
    },
    {
      code: 'import { strictEqual } from "node:assert/strict";',
      errors: [disallowedMemberError],
      filename: testFile,
      name: "named import from default-only allowlisted node:assert/strict",
    },
    {
      code: 'import * as assert from "node:assert/strict";',
      errors: [disallowedMemberError],
      filename: testFile,
      name: "namespace import from default-only allowlisted node:assert/strict",
    },
    {
      code: 'import assert, { ok } from "node:assert/strict";',
      errors: [disallowedMemberError],
      filename: testFile,
      name: "default plus disallowed named import from node:assert/strict",
    },
    {
      code: 'import "node:assert/strict";',
      errors: [disallowedMemberError],
      filename: testFile,
      name: "side-effect import of allowlisted node:assert/strict",
    },
    {
      code: 'const a = require("node:assert/strict"); const b = await import("node:assert/strict"); export * from "node:assert/strict";',
      errors: [genericError, genericError, genericError],
      filename: testFile,
      name: "non-static references bypass permanent static import allowance",
    },
    {
      code: 'import { Script } from "node:vm";',
      errors: [disallowedMemberError],
      filename: "packages/opencode-directorate/test/gui-bundle.ts",
      name: "unlisted named import on allowlisted file",
    },
    {
      code: 'import * as vm from "node:vm";',
      errors: [disallowedMemberError],
      filename: "packages/opencode-directorate/test/gui-bundle.ts",
      name: "namespace import on allowlisted file",
    },
    {
      code: 'import vm from "node:vm";',
      errors: [disallowedMemberError],
      filename: "packages/opencode-directorate/test/gui-bundle.ts",
      name: "default import on named-only allowlisted file",
    },
    {
      code: 'import { type ExecSyncOptions } from "node:child_process";',
      errors: [disallowedMemberError],
      filename: "packages/opencode-directorate/test/typescript-project.ts",
      name: "unlisted inline type specifier on allowlisted file",
    },
    {
      code: 'import type { ExecSyncOptions } from "node:child_process";',
      errors: [disallowedMemberError],
      filename: "packages/opencode-directorate/test/typescript-project.ts",
      name: "unlisted import type on allowlisted file",
    },
    {
      code: 'import { tmpdir } from "node:os";',
      errors: [disallowedMemberError],
      filename:
        "packages/opencode-directorate/src/platform/process-identity.ts",
      name: "unlisted os member on process-identity.ts is rejected",
    },
    {
      code: 'import { readFileSync } from "node:fs";',
      errors: [fsError],
      filename: testFile,
      name: "ordinary test cannot use another file's fs allowance",
    },
    {
      code: 'import { promisify } from "node:util";',
      errors: [disallowedMemberError],
      filename: "packages/opencode-directorate/test/run.ts",
      name: "CLI util allowance does not include promisify",
    },
    {
      code: 'import * as fs from "node:fs";',
      errors: [disallowedMemberError],
      filename: "packages/opencode-directorate/test/git-fixture.ts",
      name: "filesystem boundary only allows named members",
    },
  ],
  valid: [
    {
      code: 'import { FileSystem, Path } from "effect";',
      filename: srcFile,
      name: "effect package import",
    },
    {
      code: 'import { test } from "bun:test"; import * as bun from "bun";',
      filename: testFile,
      name: "bun built-ins are allowed",
    },
    {
      code: 'import fsExtra from "fs-extra"; import { helper } from "test";',
      filename: srcFile,
      name: "third-party fs-extra and bare test are not Node built-ins",
    },
    {
      code: 'import assert from "node:assert/strict";',
      filename: testFile,
      name: "permanent default allowance for node:assert/strict in test/**",
    },
    {
      code: 'import { runInThisContext } from "node:vm";',
      filename: "packages/opencode-directorate/test/gui-bundle.ts",
      name: "permanent named allowance in gui-bundle.ts",
    },
    {
      code: 'import { runInThisContext as evalBundle } from "node:vm";',
      filename: "packages/opencode-directorate/test/gui-bundle.ts",
      name: "aliased permanent named allowance in gui-bundle.ts",
    },
    {
      code: 'import { ChildProcess } from "node:child_process"; import { once } from "node:events";',
      filename: "packages/opencode-directorate/test/typescript-project.ts",
      name: "permanent named allowances in typescript-project.ts",
    },
    {
      code: 'import type { ChildProcess } from "node:child_process";',
      filename: "packages/opencode-directorate/test/typescript-project.ts",
      name: "type import of allowlisted member",
    },
    {
      code: 'import { hostname } from "node:os";',
      filename:
        "packages/opencode-directorate/src/platform/process-identity.ts",
      name: "permanent named allowance in process-identity.ts",
    },
    {
      code: 'import { chmodSync } from "node:fs";',
      filename:
        "packages/opencode-directorate/test/git-tools/seal-fixes.test.ts",
      name: "permanent named fs allowance in seal-fixes.test.ts",
    },
    {
      code: 'import path from "node:path"; path.join("fixtures", "golden.json");',
      filename: testFile,
      name: "synchronous test path operations use the default import",
    },
    {
      code: 'import { cpSync } from "node:fs";',
      filename: "packages/opencode-directorate/test/git-fixture.ts",
      name: "Git fixture may copy worktree templates synchronously",
    },
    {
      code: 'import { parseArgs } from "node:util";',
      filename: "packages/opencode-directorate/test/run.ts",
      name: "runner CLI may use parseArgs",
    },
    {
      code: 'const require = (id: string) => id; const x = require("node:fs");',
      filename: srcFile,
      name: "shadowed local require is ignored",
    },
    {
      code: 'const process = { getBuiltinModule: (id: string) => id }; const x = process.getBuiltinModule("node:fs");',
      filename: srcFile,
      name: "shadowed local process.getBuiltinModule is ignored",
    },
  ],
});
