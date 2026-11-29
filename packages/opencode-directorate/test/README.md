# Verifying quickly

Run these from `packages/opencode-directorate`. Every `node --test` here uses a 60-second per-test timeout, so a hang fails in about a minute and names its test.

## While you work: one file, or what your change reaches

- `bun run test:file test/<file>.test.ts`: one file (`node --test --test-timeout=60000`). Add `--test-name-pattern="<title fragment>"` to run one test.
- `bun run test:changed [<git-ref>]`: the test files that changed since `ref`, plus every test file that imports a changed file, directly or not. The ref defaults to the merge-base with `v0.2.0-development`. `node test/changed.ts [<ref>]` only lists them. The scan reads literal relative imports. It cannot see computed import specifiers, files a test reads at run time (fixtures, `agents/`, `skills/`, the built `dist/` bundle, the statecharts), scripts a test spawns, or dependencies under `node_modules`. A change to any of those needs the full suite.
- `bun run controls --changed [<git-ref>]`: only the negative controls whose mutated file or guarding test changed since `ref`, or a test helper that guard imports. It prints the controls it skipped and leaves `controls/RESULTS.md` alone. `--only <id>[,<id>…]` runs named controls.

Tests on the `TestClock` must not wait on the wall clock: step virtual time (`settled(adjust)` in `harness.ts`). A test that holds a read, write, admission, or event must not leave it held when an assertion fails. The harness's read and write hooks, `holdNext`, and `duringAdmission` are released at the test's end. Wrap any other hold in `orTestEnd` or `releasable`, or release it in a finalizer.

## Before a merge: the full gate, once

`bun run verify` runs, in the order that fails fastest:

1. the atlas citations (`test/statecharts-citations.test.ts`, under a second);
2. `bun run check` from the repository root: lint, formatting, type checking, the build, and the whole suite;
3. `bun run controls`: every negative control and its baseline, which rewrites `controls/RESULTS.md`.

Run the full gate once per merge, not after every edit. While you edit, use the commands above.
