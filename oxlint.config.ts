import { defineConfig } from "oxlint";
import core from "ultracite/oxlint/core";

import { startLintCompiler } from "./tools/oxlint/directorate/rules/compiler.ts";

// Start the shared TypeScript compiler before Oxlint reserves its worker arenas.
// On Linux, forking from a JS rule after that reservation can hit ENOMEM.
startLintCompiler();

const executableExtensions = "{ts,tsx,js,jsx,mjs,cjs,mts,cts}";
const sourceExecutables = `packages/opencode-directorate/src/**/*.${executableExtensions}`;
const testExecutables = `packages/opencode-directorate/test/**/*.${executableExtensions}`;

export default defineConfig({
  env: core.env,
  extends: [core],
  ignorePatterns: [
    ...core.ignorePatterns,
    "tools/oxlint/anti-slop/**",
    ".agents/**",
    ".claude/**",
  ],
  jsPlugins: [
    { name: "anti-slop", specifier: "./tools/oxlint/anti-slop/index.ts" },
    {
      name: "anti-slop-effect",
      specifier: "./tools/oxlint/anti-slop/effect/index.ts",
    },
    { name: "directorate", specifier: "./tools/oxlint/directorate/index.ts" },
    {
      name: "effect-starter",
      specifier: "@rc312/oxlint-rules/effect-starter",
    },
    { name: "strict", specifier: "@rc312/oxlint-rules/strict" },
    {
      // @xstate/effect's own rule: an Effect returned from an inline enqueue callback, or inline Effect logic handed to
      // enq.spawn, is silently discarded. Loaded from the package that ships it (Bun installs it per package).
      name: "xstate-effect",
      specifier:
        "./packages/opencode-directorate/node_modules/@xstate/effect/dist/xstate-effect-oxlint.js",
    },
  ],
  overrides: [
    {
      // The modeling rules of packages/opencode-directorate/src/AGENTS.md that a syntax tree can check.
      files: ["packages/opencode-directorate/src/**/*.{ts,tsx,cts,mts}"],
      rules: {
        "anti-slop-effect/no-manual-tagged-type": "error",
        "anti-slop-effect/no-ordie-in-service-construction": "error",
        "anti-slop-effect/no-static-effect-service-forwarders": "error",
        "anti-slop-effect/no-test-code-in-src": "error",
        "anti-slop-effect/no-unbounded-retry": "error",
        "anti-slop-effect/prefer-tagged-error-handling": "error",
        "anti-slop-effect/require-cause-when-narrowing": "error",
        "anti-slop-effect/throw-in-effect-gen": "error",
        "anti-slop/no-reprovide-ambient-service": "error",
        "directorate/no-agent-id-in-string": "error",
        "directorate/no-anonymous-table": "error",
        "directorate/no-comment": "error",
        "directorate/no-handwritten-object-type": "error",
        "directorate/no-incidental-facade": "error",
        "directorate/no-manual-signal-registry": "error",
        "directorate/no-name-comparison": "error",
        "directorate/no-raw-time": "error",
        "directorate/no-target-outside-machine": "error",
        "directorate/no-untyped-effect-error": "error",
        "directorate/prefer-effect-fn": "error",
        "strict/context-service-identifier-format": "error",
        "strict/effect-fn-naming-convention": "error",
        "strict/no-effect-runtime-as-never": "error",
        "strict/no-or-die-on-try-promise": "error",
        "strict/no-promise-without-catch": "error",
        "strict/prefer-schema-type-property": "error",
      },
    },
    {
      // These Review handoffs run a caller-supplied Effect on another fiber. Its
      // generic R is opaque here; the worker must receive the caller's context.
      excludeFiles: [
        "packages/opencode-directorate/src/review/active-seal.ts",
        "packages/opencode-directorate/src/review/capture.ts",
        "packages/opencode-directorate/src/review/door-access.ts",
      ],
      files: ["packages/opencode-directorate/src/**/*.{ts,tsx,cts,mts}"],
      rules: { "anti-slop-effect/prefer-yield-service": "error" },
    },
    {
      files: ["packages/opencode-directorate/src/**/*.{ts,tsx,mts}"],
      rules: { "typescript/no-require-imports": "error" },
    },
    {
      // Effect fixtures use the same typed time and transition rules as production.
      files: [
        "packages/opencode-directorate/test/inmemory-runtime/**/*.ts",
        "packages/opencode-directorate/test/sync.ts",
        "packages/opencode-directorate/test/xstate-effect/**/*.ts",
      ],
      rules: { "directorate/no-raw-time": "error" },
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
      ],
      rules: { "directorate/no-target-outside-machine": "error" },
    },
    {
      files: [sourceExecutables],
      rules: {
        "directorate/module-boundaries": "error",
        "directorate/prefer-source-imports": "error",
      },
    },
    {
      files: [sourceExecutables, testExecutables],
      rules: { "directorate/prefer-effect-platform-service": "error" },
    },
    {
      files: [testExecutables, `tools/**/*.${executableExtensions}`],
      rules: { "directorate/no-manual-test-process-control": "error" },
    },
    {
      files: [
        "packages/opencode-directorate/src/**/*.{ts,tsx,cts,mts}",
        "packages/opencode-directorate/test/**/*.{ts,tsx,cts,mts}",
      ],
      rules: { "directorate/no-inline-machine-effect": "error" },
    },
    {
      // Native waits and raw promises bypass Effect's Clock, TestClock, Deferred, Latch, and interruption semantics.
      files: [sourceExecutables, testExecutables],
      rules: {
        "directorate/no-native-wait": "error",
        "directorate/no-process-storage-slot": "error",
        "eslint/no-restricted-globals": [
          "error",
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
        "directorate/no-native-wait": "off",
        "eslint/no-restricted-globals": "off",
        "eslint/no-restricted-imports": "off",
        "eslint/no-restricted-properties": "off",
      },
    },
    {
      // Enforce the Node built-in boundary policy independently of timer overrides.
      files: [sourceExecutables, testExecutables],
      rules: {
        "directorate/no-node-builtins": "error",
      },
    },
  ],
  rules: {
    "anti-slop-effect/no-manual-effect-error-tag": "error",
    "anti-slop-effect/no-manual-tag-comparison": "error",
    "anti-slop-effect/no-manual-tagged-construction": "error",
    "anti-slop-effect/no-service-constructor-imports": "error",
    "anti-slop-effect/prefer-effect-match": "error",
    // Replaces unicorn/throw-new-error, which reports Schema.TaggedError<E>() and Schema.Error<E>().
    "anti-slop-effect/throw-new-error": "error",
    "anti-slop/no-array-filter-map": "error",
    "anti-slop/no-chained-type-assertions": "error",
    "anti-slop/no-conditional-empty-object-spread": "error",
    "anti-slop/no-known-value-widening": "error",
    "anti-slop/no-module-mocking": "error",
    "anti-slop/no-object-parameters": "error",
    "anti-slop/no-reduce-accumulator-copy": "error",
    "anti-slop/no-reflect-apply": "error",
    "anti-slop/no-reflect-get": "error",
    "anti-slop/no-runtime-typeof": "error",
    "anti-slop/no-shape-in-symbol-names": "error",
    "anti-slop/no-unknown-parameters": "error",
    "anti-slop/no-unknown-returns": "error",
    "anti-slop/no-unknown-type-aliases": "error",
    "anti-slop/no-unsafe-dictionary-type": "error",
    "anti-slop/no-widen-then-assert": "error",
    "anti-slop/require-readable-spacing": "error",
    "anti-slop/require-safety-comment-for-type-assertion": "error",
    "effect-starter/no-global-this-or-declare-module": "error",
    // Slices colocate Schema.Class / Schema.TaggedClass / Schema.TaggedError definitions.
    "max-classes-per-file": "off",
    "oxc/no-accumulating-spread": "error",
    "unicorn/throw-new-error": "off",
    "xstate-effect/no-inline-effect": "error",
  },
});
