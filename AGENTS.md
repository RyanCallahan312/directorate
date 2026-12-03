# Directorate

Use the [`effect-ts` skill](.agents/skills/effect-ts/SKILL.md) when writing or reviewing Effect code. Prefer the installed Effect source and documentation over upstream examples when APIs differ.

Run `bun install --frozen-lockfile` to install dependencies. Use `bun run typecheck` for TypeScript and Effect diagnostics.

From the repository root, use `bun run` for project scripts and installed tools. Do not use `bun x` or hardcode `node_modules/.bin` paths for tools already installed by the project.

- While iterating, run only fast checks (lint, formatting, and type checking) and tests scoped to the change.
- `bun run check` runs lint, formatting checks, type checking, and tests. `bun run ci` is the complete local verification gate.
- Do not run `bun run ci:stress` unless the user explicitly asks for it, even for concurrency or test-harness changes.
- `bun run lint` runs lint and formatting checks without type checking or tests.
- `bun run oxlint <path>` runs only Oxlint on the specified files or directories.
- `bun run oxfmt <path>` formats the specified files or directories in place.
- `node --test 'tools/oxlint/directorate/**/*.test.ts'` runs the tests of the repository's own Oxlint rules (`tools/oxlint/directorate/`); `tools/oxlint/anti-slop/` is vendored.

## Every diagnostic is a failure

Lint, formatting, type checking, builds, and tests must exit `0` and print no errors, warnings, hints, notices, or informational diagnostics. That includes Effect language-service diagnostics at every severity: `ignoreEffectSuggestionsInTscExitCode: false` makes suggestions fail `tsc`, too. A passing test run prints nothing but the runner's results. A test that deliberately triggers a logged failure captures it and asserts it (`expectWarnings` in `packages/opencode-directorate/test/logs.ts`). Never silence a diagnostic with a disable comment, an ignore entry, or a relaxed config: fix its cause. "Left as informational" is not an acceptable outcome.
