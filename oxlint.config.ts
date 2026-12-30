import base from "@rc312/oxlint-rules";
import effectStarter from "@rc312/oxlint-rules/configs/effect-starter";
import effectStrict from "@rc312/oxlint-rules/configs/effect-strict";
import strictRules from "@rc312/oxlint-rules/configs/strict";
import { defineConfig } from "oxlint";
import type { OxlintOverride } from "oxlint";
import core from "ultracite/oxlint/core";

import { startLintCompiler } from "./tools/oxlint/directorate/rules/compiler.ts";
import { PERMANENT_ALLOWANCES } from "./tools/oxlint/directorate/rules/node-builtins-policy.ts";
import { additionalProcessLaunchers } from "./tools/process-launchers.ts";

// Start the shared TypeScript compiler before Oxlint reserves its worker arenas.
// On Linux, forking from a JS rule after that reservation can hit ENOMEM.
startLintCompiler();

const executableExtensions = "{ts,tsx,js,jsx,mjs,cjs,mts,cts}";
const sourceRoot = "packages/opencode-directorate/src";
const testRoot = "packages/opencode-directorate/test";
const sourceExecutables = `${sourceRoot}/**/*.${executableExtensions}`;
const testExecutables = `${testRoot}/**/*.${executableExtensions}`;

const mcpRoots = [
  "packages/antigravity-directorate",
  "packages/directorate-mcp",
  "packages/codex-directorate",
  "plugins/claude-directorate",
];

const mcpSourceExecutables = mcpRoots.map(
  (root) => `${root}/src/**/*.${executableExtensions}`
);

const mcpTestExecutables = mcpRoots.map(
  (root) => `${root}/test/**/*.${executableExtensions}`
);

const allowedFacades = [
  "agents/agents.ts",
  "dispatch/dispatch.ts",
  "ledger/ledger.ts",
  "platform/claims.ts",
  "platform/git.ts",
  "platform/host.ts",
  "platform/mailroom.ts",
  "platform/platform.ts",
  "platform/station.ts",
  "records/lease.ts",
  "records/records.ts",
  "report/report.ts",
  "review/binding.ts",
  "review/review.ts",
  "seal/seal.ts",
  "settings/settings.ts",
].map((entry) => `${sourceRoot}/${entry}`);

export default defineConfig({
  env: core.env,
  extends: [core, base, strictRules, effectStrict, effectStarter],
  ignorePatterns: [...core.ignorePatterns, ".agents/**", ".claude/**"],
  jsPlugins: [
    { name: "directorate", specifier: "./tools/oxlint/directorate/index.ts" },
    {
      // @xstate/effect's own rule: an Effect returned from an inline enqueue callback, or inline Effect logic handed to
      // enq.spawn, is silently discarded. Loaded from the package that ships it (Bun installs it per package).
      name: "xstate-effect",
      specifier:
        "./packages/opencode-directorate/node_modules/@xstate/effect/dist/xstate-effect-oxlint.js",
    },
  ],
  options: {
    typeAware: true,
    denyWarnings: true,
    reportUnusedDisableDirectives: "error",
  },
  overrides: [
    {
      // The modeling rules of packages/opencode-directorate/src/AGENTS.md that a syntax tree can check.
      files: [
        `${sourceRoot}/**/*.{ts,tsx,cts,mts}`,
        ...mcpRoots.map((root) => `${root}/src/**/*.{ts,tsx,cts,mts}`),
      ],
      rules: {
        "directorate/no-agent-id-in-string": "error",
        "directorate/no-target-outside-machine": "error",
        "strict/no-incidental-facade": [
          "error",
          {
            allowedFacades,
            ignoreFiles: [`${sourceRoot}/rpc.ts`],
          },
        ],
      },
    },
    {
      // These Review handoffs run a caller-supplied Effect on another fiber. Its
      // generic R is opaque here; the worker must receive the caller's context.
      files: [
        `${sourceRoot}/review/active-seal.ts`,
        `${sourceRoot}/review/capture.ts`,
        `${sourceRoot}/review/door-access.ts`,
      ],
      rules: { "anti-slop-effect/prefer-yield-service": "off" },
    },
    {
      // These integration tests await the Promise-based host and assertion APIs.
      // Rejections abort the fixture as defects, preserving the original assertion.
      files: [
        "host-tool-context.test.ts",
        "plugin-core/chaos.test.ts",
        "plugin-core/hook-bounds.test.ts",
        "plugin-core/plugin-setup.test.ts",
        "plugin-lifecycle/plugin-root-lifecycle.test.ts",
        "plugin-lifecycle/review-actor-handover.test.ts",
        "plugin-lifecycle/review-filing.test.ts",
        "plugin-lifecycle/settings-standby.test.ts",
        "plugin-review/children.test.ts",
        "plugin-review/core.test.ts",
        "plugin-review/recovery.test.ts",
        "plugin-review/session.test.ts",
        "plugin-settings.test.ts",
        "records-store/records-export.test.ts",
        "ship-lifecycle/station.test.ts",
        "xstate-effect/core.ts",
      ].map((file) => `${testRoot}/${file}`),
      rules: { "strict/no-promise-without-catch": "off" },
    },
    {
      // Harness bridges wait on native completion signals or keep a fixture's
      // scope alive around Promise-based runners. An unexpected rejection is a harness defect.
      files: [
        "blackbox/fake-host.ts",
        "changed.test.ts",
        "ci/run.test.ts",
        "harness.ts",
        "host-tool-context/refresh.ts",
        "machine-protocol/binding-schedules.ts",
        "overlap/worker.ts",
        "plugin-support.ts",
        "process.ts",
        "run.ts",
        "surface.ts",
        "wire/revision.ts",
        "wire/suite.ts",
      ].map((file) => `${testRoot}/${file}`),
      rules: { "strict/no-promise-without-catch": "off" },
    },
    {
      // Keep the scoped Git shim alive while the plain Bun test runner owns its jobs.
      files: ["tools/test-tools.ts"],
      rules: { "strict/no-promise-without-catch": "off" },
    },
    {
      // Effect fixtures use the same typed time and transition rules as production.
      files: [
        "packages/opencode-directorate/test/inmemory-runtime/**/*.ts",
        "packages/opencode-directorate/test/sync.ts",
        "packages/opencode-directorate/test/xstate-effect/**/*.ts",
        ...mcpTestExecutables,
      ],
      rules: { "strict/no-raw-time": "error" },
    },
    {
      files: [
        "packages/opencode-directorate/test/controls/fixtures/nested-requirements.ts",
        "packages/opencode-directorate/test/dispatch-services/mailroom-pump-disposition.test.ts",
        "packages/opencode-directorate/test/inmemory-runtime/**/*.ts",
        "packages/opencode-directorate/test/machine-checks/machines-matrix.test.ts",
        "packages/opencode-directorate/test/machines/fixtures/**/*.{ts,cts,mts}",
        "packages/opencode-directorate/test/machine-routing/driver.test.ts",
        "packages/opencode-directorate/test/xstate-effect/**/*.ts",
        ...mcpTestExecutables,
      ],
      rules: { "directorate/no-target-outside-machine": "error" },
    },
    ...[
      sourceRoot,
      ...mcpRoots.map((root) => `${root}/src`),
    ].map<OxlintOverride>((rootDir) => ({
      files: [`${rootDir}/**/*.${executableExtensions}`],
      rules: {
        "directorate/module-boundaries": "error",
        "strict/prefer-source-imports": ["error", { rootDir }],
      },
    })),
    {
      files: [
        testExecutables,
        ...mcpTestExecutables,
        `tools/**/*.${executableExtensions}`,
      ],
      rules: {
        "strict/no-manual-test-process-control": [
          "error",
          { additionalLaunchers: additionalProcessLaunchers },
        ],
      },
    },
    {
      files: [
        `${sourceRoot}/**/*.{ts,tsx,cts,mts}`,
        "packages/opencode-directorate/test/**/*.{ts,tsx,cts,mts}",
        ...mcpRoots.map((root) => `${root}/src/**/*.{ts,tsx,cts,mts}`),
        ...mcpRoots.map((root) => `${root}/test/**/*.{ts,tsx,cts,mts}`),
      ],
      rules: { "directorate/no-inline-machine-effect": "error" },
    },
    {
      // Native waits and raw promises bypass Effect's Clock, TestClock, Deferred, Latch, and interruption semantics.
      files: [
        sourceExecutables,
        testExecutables,
        ...mcpSourceExecutables,
        ...mcpTestExecutables,
      ],
      rules: {
        "eslint/no-restricted-globals": [
          "error",
          "global",
          {
            message:
              "Use Effect Clock/TestClock, machine delays, Deferred, or Latch instead of setTimeout.",
            name: "setTimeout",
          },
          {
            message:
              "Use Effect Clock/TestClock, Schedule, or machine delays instead of setInterval.",
            name: "setInterval",
          },
        ],
        "eslint/no-restricted-imports": [
          "error",
          {
            paths: [
              {
                message:
                  "Use Effect Clock/TestClock or machine delays instead of node:timers/promises.",
                name: "node:timers/promises",
              },
              {
                message:
                  "Use Effect Clock/TestClock or machine delays instead of timers/promises.",
                name: "timers/promises",
              },
            ],
          },
        ],
        "eslint/no-restricted-properties": [
          "error",
          {
            message:
              "Use Effect Deferred or Latch instead of Promise.withResolvers.",
            object: "Promise",
            property: "withResolvers",
          },
          {
            message:
              "Use Effect Clock/TestClock or causal synchronization instead of Bun.sleep.",
            object: "Bun",
            property: "sleep",
          },
          {
            message:
              "Use Effect Clock/TestClock or causal synchronization instead of Bun.sleepSync.",
            object: "Bun",
            property: "sleepSync",
          },
        ],
      },
    },
    {
      // Genuine real-OS subprocess fixtures and control-harness wall-clock guards where live OS timers are the contract.
      files: [
        "packages/opencode-directorate/test/overlap/stuck-worker.ts",
        "packages/opencode-directorate/test/controls/harness.test.ts",
      ],
      rules: {
        "eslint/no-restricted-globals": ["error", "global"],
        "eslint/no-restricted-imports": "off",
        "eslint/no-restricted-properties": "off",
        "strict/no-native-wait": "off",
      },
    },
    {
      // Enforce the Node built-in boundary policy independently of timer overrides.
      files: [
        sourceExecutables,
        testExecutables,
        ...mcpSourceExecutables,
        ...mcpTestExecutables,
      ],
      rules: {
        "strict/no-node-builtins": [
          "error",
          { allowances: PERMANENT_ALLOWANCES },
        ],
      },
    },
  ],
  rules: {
    "no-sequences": ["error", { allowInParentheses: false }],
    "no-restricted-globals": ["error", "global"],
    "typescript/ban-ts-comment": [
      "error",
      {
        "ts-expect-error": true,
        "ts-ignore": true,
        "ts-nocheck": true,
        "ts-check": false,
      },
    ],
    "anti-slop/no-disabled-type-assertion-rules": "error",
    "anti-slop/max-ternary-depth": "error",
    "anti-slop/no-conditional-spread": "error",
    "anti-slop/no-dev-env-branch": "error",
    "anti-slop/no-instanceof": "error",
    "anti-slop-effect/no-service-parameters": "error",
    "anti-slop-effect/require-operation-span": "error",
    "anti-slop-effect/require-service-make-layer": "error",
    "anti-slop-effect/stream-large-files": "error",
    "xstate-effect/no-inline-effect": "error",
  },
});
