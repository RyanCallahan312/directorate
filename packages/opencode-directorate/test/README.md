# Verifying quickly

Run these from `packages/opencode-directorate`. The per-test timeout defaults to 60 seconds; tests that stage releases or generate long traces may set their own timeout.

## While you work: one file, or what your change reaches

- `bun run test:file test/<file>.test.ts`: one file (`bun test --timeout 60000`). Add `-t "<title fragment>"` to run one test.
- `bun run test:changed [<git-ref>]`: run the suites reached by changes since the integration merge base (`sem/integration`, falling back to `main`) or the supplied ref. Selection includes runtime inputs as well as imports. Unknown or deleted inputs select the full suite and print the reason. `bun test/changed.ts [<git-ref>]` lists the selection without running it.
- `bun run controls --changed [<git-ref>]`: run the affected negative controls. `--only <id>[,<id>…]` runs named controls; `--applies` checks their mutation and guard references.

On a TypeScript upgrade, run `bun run test:file test/native-compiler-lifecycle.test.ts` to verify that closing overlapping compiler sessions reaps every child.

Tests on the `TestClock` must not wait on the wall clock: step virtual time (`settled(adjust)` in `harness.ts`). A test that holds a read, write, admission, or event must not leave it held when an assertion fails. The fake host's read and write hooks, `holdNext`, and `duringAdmission` are released at the test's end. Wrap any other hold in `orTestEnd` or `releasable`, or release it in a finalizer.

## The fake OpenCode host

Tests run the plugin against a shared fake OpenCode host in `test/blackbox/`: the event bus (`event-bus.ts`), the inbox and its history projection (`inbox.ts`), the session, instruction, and storage doubles (`doubles.ts`), the registration editors (`registry.ts`), the invokers (`invokers.ts`), and the admission and ship-write faults (`faults.ts`). Where two hosts need different behaviour, change the shared piece rather than copying it.

- `blackbox/fake-host.ts` assembles the host the example tests use. `harness.ts` is its `bun:test` adapter: it owns the temporary state root and repositories, closes each test's activations and releases its holds when the test ends, and checks logs and process tables after every test. Each test gets its own host world, `testWorld()`, holding storage, instruction entries, the inbox, and session records. Every activation the test builds shares that world, including a second Location and the activation a reload builds, unless the test passes another. The next test starts from an empty world.
- `ship-property-support.ts` and `dispatch-property-support.ts` assemble the hosts for the Ship handoff and Dispatch settlement properties. `surface.ts` records the plugin's registrations through the shared registry.

A change to a shared piece can affect every fake-host suite. Run `bun run test:changed` and the properties whose host uses the piece.

The [tool context witness](host-tool-context/README.md) compares the fake to an invocation captured through the published OpenCode tool registry. Follow its refresh command when upgrading the host; ordinary tests read the trace offline.

## Before a merge: run local CI once

Run `bun run ci` at the repository root, or `bun run verify` here. Use the Node and Bun versions in `mise.toml`. CI includes the frozen install, GUI build, lint and format checks, patched typecheck, lint-rule and Effect-skill checks, package tests, and every active mutation and its pristine baseline.

Use `bun run controls` for a current report. Contract controls follow the promise across refactors. When retiring a regression control, identify its replacement or explain why its failure is no longer possible or promised.

The [property matrix](PROPERTIES.md) distinguishes product, compatibility and policy checks. The cross-release tests use separate frozen installs for the disk format and one shared runtime for hot overlap. Run `bun run test:file test/contracts.test.ts` and `bun run test:file test/reload-overlap.test.ts` when changing stored records or process tables.

Each package pass gets a private home and XDG directories so your global Git ignore file cannot hide files from a test fixture.

On macOS, when `PATH` selects `/usr/bin/git`, CI resolves its real binary with `xcrun`. If `/bin/dash` is executable and the temporary path contains no colon, CI puts a directory containing only a Git launcher first on the test `PATH`, leaving the remaining entries in order. Otherwise, CI keeps the resolved Git directory just before `/usr/bin`.

## Stress testing: explicit request only

Run `bun run ci:stress` from the repository root only when explicitly requested. It installs dependencies and builds the GUI once, then runs the whole package suite in up to three sequential passes (stopping on failure), with limits of 4, 8, and 12 concurrent Bun jobs. Each pass uses a different seed for the Dispatch, Ship handoff, and in-memory scheduling properties. The three Dispatch shards share the pass seed and split its 600 traces. Normal CI and mutation controls retain their fixed seeds.

Run the printed replay command from `packages/opencode-directorate`. `bun test/run.ts --stress-seed <seed> --jobs <concurrency>` repeats the pass and its job limit; append `--shard <index>` to run only the failing job, retaining the same files, preloads, and Dispatch slice. Use full-pass replay when investigating interference among jobs.
