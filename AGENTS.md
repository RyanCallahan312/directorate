# Directorate

## Before the first edit: Model / Own / Bound / Prove

- **Model:** Give the domain concept an Effect Schema and derive its type.
- **Own:** Find the owning slice, its writer, and the Scope that owns its resources. See the [ownership map](packages/opencode-directorate/ARCHITECTURE.md#slices-and-dependency-bands).
- **Bound:** Trace the normal entry point and use its existing capability seam for I/O, waits, and writes.
- **Prove:** Choose the smallest check that observes the actual promise. Start with the [test style chooser](packages/opencode-directorate/test/README.md#test-style-chooser).

For lifecycle, ownership, or authority edits only (skip for routine changes), record five lines in the existing plan or task:

1. Ordinary entry point and its caller-visible promise.
2. Data owner, authorized writer, and resource lifetime owner.
3. Wait, admission, and cancellation protocol.
4. One vulnerable sequence and the assertion that observes its outcome.
5. Exact proof artifact: test file and case, replay command, or control ID.

Use the [`effect-ts` skill](.agents/skills/effect-ts/SKILL.md) when writing or reviewing Effect code. Prefer the installed Effect source and documentation over upstream examples when APIs differ.

Run `bun install --frozen-lockfile` with Bun 1.5.0. The prepare hook patches `tsrs` with Effect diagnostics. Type-aware Oxlint uses `tsrs-lint`. Keep Node available for RuleTester and the MCP launchers.

Use the [testing skill](.agents/skills/testing/SKILL.md) for harnesses, tests and verification.

From the repository root, use `bun run` for project scripts and installed tools. Do not use `bun x` or hardcode `node_modules/.bin` paths for tools already installed by the project.

For Effect/Bun platform utilities and the `strict/no-node-builtins` and `strict/prefer-effect-platform-service` guardrails, see the [test utility guide](packages/opencode-directorate/test/README.md) and the [source platform boundaries](packages/opencode-directorate/src/AGENTS.md#platform-boundaries).

## Fast iteration and testing

Work from the narrowest check outward; do not run full suites while iterating on a localized change.

1. **Edit loop (seconds):**
   - Format and lint touched paths only: `bun run oxfmt <path>` and `bun run oxlint <path>`.
   - Run one test file or case: `bun run --cwd packages/opencode-directorate test:file ./test/<path> [-t "<title>"]`.
   - Run tests reached by your diff: `bun run --cwd packages/opencode-directorate test:changed` (use `HEAD` for only uncommitted changes; add `--all` to include the deferred release and compiler checks). Preview with `bun test/changed.ts` from the package.
   - When editing the Antigravity or Codex servers (`packages/antigravity-directorate`, `packages/codex-directorate`): `bun run --cwd packages/antigravity-directorate test` / `bun run --cwd packages/codex-directorate test` (~1s) and `typecheck`.
   - When editing `tools/` or lint rules: `bun run test:tools` (~2s) or `node --test 'tools/oxlint/directorate/**/*.test.ts'`.
2. **Pre-handoff verification:**
   - `bun run lint` runs full format and Oxlint checks; `bun run typecheck` checks TypeScript and Effect diagnostics across the package and `tools/`.
   - `bun run test` runs the fast inner-loop package suite and `test:tools`.
   - `bun run check` runs lint, typecheck, fast tests, `test:tools`, and `controls --applies`.
3. **Deferred checks and local pre-merge gate:**
   - The fast loop omits the compiler architecture, arbitrary, and machine checks (`--suite policy`) and cross-release `v0.2.2` wire/restart-upgrade checks (`--suite compatibility`).
   - Run `bun run check:effect-skill` when changing the Effect skill or its toolchain; it checks links, APIs, and examples.
   - Run targeted checks when relevant: `bun run controls --changed` (or `--only <id>`, `--tier contract|regression`), `bun test/run.ts --suite <product|compatibility|harness|policy>` from `packages/opencode-directorate`, or `bun run --cwd packages/opencode-directorate test:all` for the complete package suite.
   - Run `bun run ci` locally as the complete verification gate before merge.
   - Do not run `bun run ci:stress` unless the user explicitly asks for it, even for concurrency or test-harness changes.

For test architecture, fake-host conventions, replay commands, and compatibility rules, see [`packages/opencode-directorate/test/README.md`](packages/opencode-directorate/test/README.md) and [`packages/opencode-directorate/test/PROPERTIES.md`](packages/opencode-directorate/test/PROPERTIES.md).

## Every diagnostic is a failure

Lint, formatting, type checking, builds, and tests must exit `0` and print no errors, warnings, hints, notices, or informational diagnostics. That includes Effect language-service diagnostics at every severity: `ignoreEffectSuggestionsInTscExitCode: false` makes suggestions fail `tsrs`, too. A passing test run prints nothing but the runner's results. A test that deliberately triggers a logged failure captures it and asserts it (`expectWarnings` in `packages/opencode-directorate/test/logs.ts`). Never silence a diagnostic with a disable comment, an ignore entry, or a relaxed config: fix its cause. "Left as informational" is not an acceptable outcome.
