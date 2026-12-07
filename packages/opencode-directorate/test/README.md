# Verifying quickly

Run these from `packages/opencode-directorate`. The per-test timeout defaults to 60 seconds; tests that stage releases or generate long traces may set their own timeout.

## While you work: the fast loop or targeted tests

`bun run test` (also used by the repository's `bun run check`) runs the fast package suite. It includes all product and harness tests, the surface, package and host conformance checks, and the JS policy checks. It leaves the compiler architecture, arbitrary coverage, and machine inventory checks and the cross-release wire and restart-upgrade checks to the complete suite.

- `bun run test:file ./test/contracts.test.ts`: run one file (`bun test --timeout 60000`). Keep the `./` prefix for leaves such as `./test/pure-seal/repo-path.ts`. Add `-t "<title fragment>"` to run one test.
- `bun run test:changed [<git-ref>] [--all]`: run affected tests against the merge base with the branch's tracked upstream, falling back to the remote default branch or `main`. Pass the integration base explicitly to check a whole PR, or `HEAD` for working-tree changes only. Selection includes runtime inputs and preserves test shards. For affected compiler policy and cross-release compatibility checks, it prints commands you can run from the repository root. Pass `--all` to include those checks in the changed run. Unknown or deleted runtime inputs select every fast test and print why; with `--all`, they select the complete suite. Documentation with no test consumers selects nothing. `bun test/changed.ts [<git-ref>] [--all]` previews the selection.
- `bun run controls --applies` (~10 s): verify that edit anchors match exactly once, that both compile twins produce their pinned results, and that the pinned guards run and pass on pristine source.
- `bun run controls --changed [<git-ref>]`: run the mutated controls affected by your diff and verify they fail at the pinned assertion. `--only <id>[,<id>…]` (or `--id <id>`) runs named controls. `--tier contract|regression` filters the selection and can be combined with `--changed`, `--only`, or `--applies`.

On a TypeScript upgrade, run `bun run test:file test/native-compiler-lifecycle.test.ts` to verify that closing overlapping compiler sessions reaps every child.

When passing several files to one Bun invocation and any use `harness.ts`, set `DIRECTORATE_BUN_PRELOAD=1` and pass `--preload ./test/bun-harness-preload.mjs` so cleanup and log checks run after tests in every file.

Tests on the `TestClock` must not wait on the wall clock: step virtual time (`settled(adjust)` in `harness.ts`). A test that holds a read, write, admission, or event must not leave it held when an assertion fails. The fake host's read and write hooks, `holdNext`, and `duringAdmission` are released at the test's end. Wrap any other hold in `orTestEnd` or `releasable`, or release it in a finalizer.

## Platform Utilities & Guardrails

### Test Style Chooser

| Use | When |
| --- | --- |
| Plain `bun:test` | Pure schemas, policy, and transitions; independent runner or artifact checks. |
| `scopedTest` / `scopedTestWith` | Effect services, scoped resources, and in-memory protocols. Add an explicit test Layer for doubles or virtual time. |
| `harness` | Behavior through the registered OpenCode plugin: tools, hooks, RPC, or activation lifecycle. |

Copy this into a file directly under `test/` for a scoped fixture. `scopedTest` provides the Effect platform and captures logs; `verifyLogs` checks that the expected warning was produced and that no unexpected warning or error escaped.

```ts
import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";

import { Effect, Path } from "effect";

import {
  makeScratchDir,
  readText,
  scopedTest,
  writeText,
} from "./effect-test.ts";
import { expectWarnings, verifyLogs } from "./logs.ts";

afterEach(verifyLogs);

test(
  "round-trips a scoped fixture and captures the expected warning",
  scopedTest(function* () {
    expectWarnings(/using the fallback fixture/u);

    const path = yield* Path.Path;
    const root = yield* makeScratchDir("directorate-fixture-");
    const file = path.join(root, "fixture.txt");

    yield* writeText(file, "fallback");
    yield* Effect.logWarning("using the fallback fixture");
    assert.equal(yield* readText(file), "fallback");
  })
);
```

For plugin-facing tests, follow the [harness recipe](#the-fake-opencode-host).

| Choose | When to use it |
| --- | --- |
| Effect-native | For behavior under test and resources owned by an Effect, use `FileSystem`, `Path`, `effect/process` (`ChildProcessSpawner`), `SecureRandom`, `Stream`, and `Scope`. |
| Bun/Web | For runner setup and independent test oracles outside Effect callbacks, use `Bun.spawn` / `Bun.spawnSync`, `Bun.file`, `Bun.write`, `Bun.CryptoHasher`, `Bun.inspect`, `import.meta.dirname`, `Bun.fileURLToPath`, and `crypto.randomUUID()`. |
| Named Node boundary | Reserve explicit, member-scoped import allowances for host or test contracts with no faithful Effect or Bun/Web substitute. |

- [`test/effect-test.ts`](effect-test.ts): pass `scopedTest(function* () { … })` to `bun:test` for a fresh Effect scope with `FileSystem`, `Path`, and `ProcessIdentity`. Use `scopedTestWith(layer)` for an additional test layer, or `runScoped(effect)` to run one scoped operation from a plain async test. Use `writeText` and `writeBytes` to create fixture files (including parent directories), `readText` to read UTF-8 text, and `writeTree` to write a set of text or byte files under a fixture root. `makeScratchDir` allocates a directory removed when the Effect scope closes.
- [`test/scratch.ts`](scratch.ts): in plain `bun:test` tests, use `makeTestDir`, which registers cleanup with `onTestFinished`.
- [`test/process.ts`](process.ts): use `runSync` for stdout or a thrown failure, `probeSync` to inspect status and output even on failure, `inheritSync` for inherited stdio and a numeric exit status, and `runAsync` for captured stdout and stderr with bounded buffering.
- [`test/wire/lines.ts`](wire/lines.ts): use `readLines` to consume a Web byte stream incrementally as an async iterable of decoded text lines.
- [`test/sync.ts`](sync.ts): use `checkpoints` for named checkpoints, scoped release/cancel gates, and diagnostic watchdogs; use `sleepWitness` to confirm a sleep is armed before advancing `TestClock`.

Keep the default `node:assert/strict` import: its `AssertionError` preserves mutation-control pins and property shrinking, and its assertion signatures narrow TypeScript types. At typed boundaries, assert on `Effect.exit` when the cause matters (failure, defect, or interruption), `Effect.result` for typed success or failure, and `Schema.decodeUnknownResult` for synchronous decode outcomes.

`directorate/no-node-builtins` denies `node:*` and bare Node built-ins by default; member-scoped allowances are in [`tools/oxlint/directorate/rules/node-builtins-policy.ts`](../../../tools/oxlint/directorate/rules/node-builtins-policy.ts). `directorate/prefer-effect-platform-service` rejects raw Node or Bun I/O inside Effect callbacks where an Effect service is available, including filesystem and subprocess calls.

## The fake OpenCode host

Tests run the plugin against a shared fake OpenCode host in `test/blackbox/`: the event bus (`event-bus.ts`), the inbox and its history projection (`inbox.ts`), the session, instruction, and storage doubles (`doubles.ts`), the registration editors (`registry.ts`), the invokers (`invokers.ts`), and the admission faults (`faults.ts`). Where two hosts need different behaviour, change the shared piece rather than copying it.

- `blackbox/fake-host.ts` assembles the host the example tests use. `harness.ts` is its `bun:test` adapter: it owns the temporary state root and repositories, closes each test's activations and releases its holds when the test ends, and checks logs and process tables after every test. Each test gets its own host world, `testWorld()`, holding storage, instruction entries, the inbox, and session records. Every activation the test builds shares that world, including a second Location and the activation a reload builds, unless the test passes another. The next test starts from an empty world.
- `dispatch-property-support.ts` assembles the Dispatch settlement property host. `surface.ts` records the plugin's registrations through the shared registry.

For example, invoke the registered settings tool and assert its reply as in [`plugin-settings.test.ts`](plugin-settings.test.ts). The harness registers its own teardown and log checks:

```ts
import { test } from "bun:test";
import assert from "node:assert/strict";

import { harness, repo } from "./harness.ts";

test("the settings tool shows the defaults", async () => {
  const { call } = await harness(repo());
  const { content } = await call(
    "directorate_configure",
    { action: "show" },
    "build",
    "cfg"
  );
  assert.match(content, /^Effective: Directorate defaults\.$/mu);
});
```

A change to a shared piece can affect every fake-host suite. Run `bun run test:changed` and the properties whose host uses the piece.

The [host conformance witness](host-tool-context/README.md) compares the test doubles with an offline trace from the published OpenCode runtime. It covers Directorate tool and hook registration, tool executor context and default progress, shared-hook mutation order and disposal, storage and instruction entries, and inbox event delivery. Follow its refresh command when upgrading the host.

The fast package contract runs the packed TUI in fresh Bun processes with the simulated OpenCode resolver. On macOS or Linux, set `DIRECTORATE_REAL_OPENCODE` to an absolute path to the pinned OpenCode binary (`2.4.4`) and run `bun test/run.ts --suite compatibility` to add the real-host PTY check. It requires `python3`, opens Global Charter through the command palette, uses a private standalone server, and terminates and reaps the PTY process group.

## Before a merge: run local CI once

Run `bun run ci` at the repository root, or `bun run verify` here. The local gate includes the frozen install, GUI build, lint and format checks, patched typecheck, lint-rule and Effect-skill checks, the complete package suite, and every active mutation and its pristine baseline. The product stage uses native Git and the harness stage tests cache parity. For the complete package suite alone, use `bun run --cwd packages/opencode-directorate test:all` from the root, or `bun test/run.ts --all` here.

Use `bun run controls` for a current report and per-tier counts. Default new and updated runtime contract guards to a stable `caseId` and `assertionId`; [the property guide](PROPERTIES.md) shows the markers. Legacy guards pin the exact title and a distinguishing `failure` substring. `--applies` checks the registration and pristine run; `--changed` checks that the mutation produces the expected assertion. Watchdog failures and assertion failures followed by stuck teardown are harness failures. `--ci` requires both tiers and rejects selection flags.

- `contract`: a user-, host-, or storage-visible safety, security, fail-closed, or durability promise that must survive sweeping internal refactors unless the product contract intentionally changes.
- `regression`: a historical bug-site or internal-wiring guard for a specific past failure mode. If a refactor replaces that mechanism, a regression control may be retired; record its replacement or why it is obsolete in [`test/controls/catalog.ts`](controls/catalog.ts).

The [property matrix](PROPERTIES.md) distinguishes `product`, `compatibility`, `harness`, and `policy`. Run one complete group with `bun test/run.ts --suite <name>`. The `policy` group includes the compiler inventory and architecture checks; the `compatibility` group includes the cross-release wire and [restart-upgrade](restart-upgrade.test.ts) checks using each revision's own frozen install. The fast product suite tests both retirement orders for same-module Station taps. Run the compatibility group when changing stored records or process tables.

When handing off verification, use the [revision-bound evidence format](PROPERTIES.md#handing-off-verification) and name omitted checks.

Each package pass gets a private home and XDG directories so your global Git ignore file cannot hide files from a test fixture.

On macOS, when `PATH` selects `/usr/bin/git`, CI resolves its real binary with `xcrun`. If `/bin/dash` is executable and the temporary path contains no colon, CI puts a directory containing only a Git launcher first on the test `PATH`, leaving the remaining entries in order. Otherwise, CI keeps the resolved Git directory just before `/usr/bin`.

## Stress testing: explicit request only

Run `bun run ci:stress` from the repository root only when explicitly requested. It installs dependencies and builds the GUI once, then runs the whole package suite in up to three sequential passes (stopping on failure), with limits of 4, 8, and 12 concurrent Bun jobs. Each pass uses a different seed for the Dispatch and in-memory scheduling properties. Each of the three Dispatch shards derives a distinct seed from the pass seed and its shard ID and generates 200 traces (600 total). Normal CI and mutation controls retain their fixed seeds.

Run the printed replay command from `packages/opencode-directorate`. `bun test/run.ts --stress-seed <seed> --jobs <concurrency>` repeats the pass and its job limit; append the printed `--shard <index>` to replay only the failing job with its original files, preloads, and shard settings. To replay a Dispatch shard directly, set both `DIRECTORATE_DISPATCH_SEED` to the pass seed and `DIRECTORATE_DISPATCH_SHARD` to the original shard ID (`0/3`, `1/3`, or `2/3`) when running `bun run test:file test/dispatch-settlement.property.test.ts -t "generated traces:"`. Use full-pass replay when investigating interference among jobs.
