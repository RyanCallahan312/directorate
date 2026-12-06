import { defineConfig } from "oxlint";
import core from "ultracite/oxlint/core";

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
        "directorate/module-boundaries": "error",
        "directorate/no-agent-id-in-string": "error",
        "directorate/no-anonymous-table": "error",
        "directorate/no-comment": "error",
        "directorate/no-handwritten-object-type": "error",
        "directorate/no-name-comparison": "error",
        "directorate/no-raw-time": "error",
        "directorate/no-target-outside-machine": "error",
        "directorate/prefer-source-imports": "error",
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
