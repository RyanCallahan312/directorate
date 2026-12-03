# Verifying quickly

Run these from `packages/opencode-directorate`. The per-test timeout defaults to 60 seconds; the generated Dispatch settlement property, the cross-revision wire suite parent, and the black-box oracle child tests each have 120 seconds.

The two overlap worker-reap fixtures also have 120 seconds for revision staging, process startup, and cleanup. Their output capture and worker reap checks each retain a 3-second bound.

## While you work: one file, or what your change reaches

- `bun run test:file test/<file>.test.ts`: one file (`node --test --test-timeout=60000`). Add `--test-name-pattern="<title fragment>"` to run one test.
- `bun run test:changed [<git-ref>]`: the test files that changed since `ref`, plus every test file that imports a changed file, directly or not. The ref defaults to the merge-base with `v0.2.0-development`. `node test/changed.ts [<ref>]` only lists them. The scan reads literal relative imports. It cannot see computed import specifiers, files a test reads at run time (fixtures, `agents/`, `skills/`, the built `dist/` bundle, the statecharts), scripts a test spawns, or dependencies under `node_modules`. A change to any of those needs the full suite.
- `bun run controls --changed [<git-ref>]`: only the negative controls whose mutated file or guarding test changed since `ref`, or a test helper that guard imports. It prints the controls it skipped and leaves `controls/RESULTS.md` alone. `--only <id>[,<id>…]` runs named controls.

The TypeScript 7.0.2 dependency patch lets `API.close()` shut down on EOF instead of racing it with SIGTERM. Its five-second watchdog starts after the transport hands off EOF and watches process exit, not stdio drain. On a TypeScript upgrade, run `bun run test:file 'test/native-compiler*.test.ts'` to check whether the patch is still needed. Keep the patch registered in the root manifest as well as the lockfile: Bun 1.3.14 does not apply a lockfile-only patch on a clean frozen install.

Tests on the `TestClock` must not wait on the wall clock: step virtual time (`settled(adjust)` in `harness.ts`). A test that holds a read, write, admission, or event must not leave it held when an assertion fails. The fake host's read and write hooks, `holdNext`, and `duringAdmission` are released at the test's end. Wrap any other hold in `orTestEnd` or `releasable`, or release it in a finalizer.

## The fake OpenCode host

Tests run the plugin against one fake OpenCode host, defined once in `test/blackbox/`: the event bus (`event-bus.ts`), the inbox and its history projection (`inbox.ts`), the session, instruction, and storage doubles (`doubles.ts`), the registration editors (`registry.ts`), the tool, hook, and command invokers (`invokers.ts`), and the admission and ship-write faults (`faults.ts`). Where two hosts need different behaviour, the difference is an option on the shared piece, so change the piece rather than copying it. `test/blackbox/` imports nothing from `src/`, because the oracle copies it into the `sem-base` tree.

- `blackbox/fake-host.ts` assembles the host the example tests use. `harness.ts` is its `node:test` adapter: it owns the temporary state root and repositories, closes each test's activations and releases its holds when the test ends, and checks logs and process tables after every test. Each test gets its own host world, `testWorld()`, holding storage, instruction entries, the inbox, and session records. Every activation the test builds shares that world, including a second Location and the activation a reload builds, unless the test passes another. The next test starts from an empty world.
- `blackbox/world.ts` assembles the black-box oracle's traced, scripted world.
- `ship-property-support.ts` and `dispatch-property-support.ts` assemble the hosts for the Ship handoff and Dispatch settlement properties. `surface.ts` records the plugin's registrations through the shared registry.

A change to a shared piece reaches every host. Run `node --test 'test/blackbox/*.test.ts'`, `bun run test:changed`, and the properties whose host uses the piece.

## Before a merge: run local CI once

Run `bun run ci` at the repository root, or `bun run verify` here. Use the Node and Bun versions in `mise.toml` and the [atlas tools](../src/statecharts/README.md). The clock includes the frozen install, GUI build, lint and format checks, patched typecheck, the repository's lint-rule and Effect-skill checks, every package test (including the Bun and GUI smoke tests), every mutation and its pristine baseline, and rebuilding and comparing the atlas. A missing tool or stale atlas fails CI. CI leaves the published atlas and the committed controls report alone.

Use `bun run controls` to regenerate `controls/RESULTS.md` after changing a mutation.

For semantic-refactor acceptance or replay only, run `bun run ci:deep` from the repository root. It first checks that `test/stored/**` and the caught controls still match `sem-base` (`tools/acceptance/`), then runs 2,000 whole-plugin scripts against it. Use `bun run ci:deep --seed <N>` to repeat a corpus. This oracle needs Git history and the `sem-base` tag; regular CI, stress passes, and mutation sandboxes do not run it.

The package suite includes the [property checks](PROPERTIES.md), stored-contract checks in both directions, and reload overlap in both activation orders. The compatibility tests use the previous release tag (`v0.2.0`). Stored bytes pass between processes with separate frozen installs. Reload exercises both source revisions in one process with the same installed dependencies. These checks answer different questions; run both when changing stored records or process tables.

One temporary Node bytecode cache is shared by the positive package tests for the entire CI invocation, including all seven stress passes. It never caches test results. The unchanged dispatch property splits its 600 cases between the test process and one satellite and reports one result. Developer test commands and mutation controls still run the property serially.

Each package pass gets a private home and XDG directories so your global Git ignore file cannot hide files from a test fixture.

On macOS, when `PATH` selects `/usr/bin/git`, CI resolves its real binary with `xcrun`. If `/bin/dash` is executable and the temporary path contains no colon, CI puts a directory containing only a Git launcher first on the test `PATH`, leaving the remaining entries in order. Otherwise, CI keeps the resolved Git directory just before `/usr/bin`.

## Concurrency or harness changes: also run stress

Run `bun run ci:stress` at the root on the same revision. It runs the entire package suite five times at normal concurrency and twice with `--test-concurrency=18`, in sequence. The stress campaign is timed separately and does not repeat the mutation, atlas, lint, or typecheck stages. When a pass fails, reproduce the named test at the reported concurrency before running the campaign again.
