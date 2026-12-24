# Effect-Native, Concurrency & Capability Testing

## Runner and enforcement

Choose the runner in [Directorate’s test guide](../../../../packages/opencode-directorate/test/README.md#test-style-chooser). Use `bun:test` for pure policies, `scopedTest` or `scopedTestWith` for services and `harness` for OpenCode hooks, tools and RPC. Run `bun run --cwd packages/opencode-directorate test:file ./test/<path>` from the root. For MCP tests use `@effect/vitest` with `it.effect` or `it.live` when OS behavior matters. Run tool contracts with `bun run test:tools`. Node owns the Oxlint RuleTester suite.

## Shared test harness

Use [effect-test.ts](../../../../packages/opencode-directorate/test/effect-test.ts) for platform services and scratch files. [logs.ts](../../../../packages/opencode-directorate/test/logs.ts) exposes `expectWarnings` and `verifyLogs`. Assert expected logs and fail on unexpected warnings or errors. For generated histories follow the [model-based testing skill](../../model-based-testing/SKILL.md) and [property replay instructions](../../../../packages/opencode-directorate/test/PROPERTIES.md).

## Schemas and properties

- **Schema codecs:** Pair `TestSchema.Asserts` (`verifyRoundTripEffect`, `arbitrary().verifyGeneration`, `decoding().failEffect`) with explicit cases covering optional fields and each union branch.
- **Cross-field filter pitfall:** Strict cross-field filters can exhaust generation. Build valid inputs constructively with `effect/Arbitrary`: combine independent fields with `Arbitrary.all`, derive correlated fields with `Arbitrary.map` (for example, end = start + positive duration), or choose a dependent generator with `Arbitrary.flatMap`. Inspect the distribution with `Arbitrary.sampleEffect` before relying on the property.
- **Command-sequence models:** Model actions with `Schema.TaggedUnion`, generate histories with `Arbitrary.array(Arbitrary.schema(Action), ...)`, maintain a minimal independent reference state, and assert agreement after every step without reading production state to plan moves.
- **Keep module top-level light:** Construct models and harnesses inside tests or per-test layers rather than at module import time; module-level construction triggers unnecessary setup work and static mutation overhead.

## Deterministic concurrency and timers

Guard these invariants in [sync.ts](../../../../packages/opencode-directorate/test/sync.ts) at the public helper boundary:

- **Witness timer registration:** Acquire `const sleeps = yield* sleepWitness()`, then `yield* Effect.forkChild(operation.pipe(sleeps.provide), { startImmediately: true })` and retain the fiber. Wait for `yield* sleeps.awaitArmed(duration)` before `TestClock.adjust`. Check just before the deadline, advance the final millisecond, then join. See [the harness example](../../../../packages/opencode-directorate/test/harness.test.ts).
- **Preserve unrelated registrations:** `sleepWitness.awaitArmed(expected)` must leave different pending sleep durations observable. Register two different sleeps concurrently and await them in either order; awaiting one must not consume, drop, or mask the other's registration.
- **Identify gates and semaphores by instance:** Concurrency gates and semaphores are identified per instance, never by diagnostic label. Two instances created with the same label must release, cancel, close, and report open or held state independently; releasing or closing one must not settle the other's waiters or merge their diagnostics. Test duplicate labels with competing waiters and verify waiter and permit cleanup.
- **Force overlap with `Deferred` / `checkpoints.gate`:** With `const sync = yield* checkpoints` and `const gate = yield* sync.gate("work")`, block the worker on `gate.enter`. Wait for `yield* gate.entered`, start the rival fiber or `Fiber.interrupt`, confirm the rival blocks or settles as promised, then `yield* gate.release` and verify final state plus resource/permit cleanup.
- **Sample status before `Fiber.interrupt`:** Scope teardown runs finalizers (closing handles, clearing refs) that mask leaks if inspected only after interruption.

## Capability boundaries

- Inject failures at the real operation's dependency: a `FileSystem` stage wrapper, an `HttpClient` fixture or a test `Layer`. Observe the public failure, cleanup and any state that must survive it.
- Use in-memory doubles for unit tests. For OS semantics, use `yield* makeScratchDir(prefix)` in a scoped test; the test scope removes it on every exit.
- Pass `isolatedTestEnv(root, extra)` explicitly to child processes. For configuration tests, supply the same values via [ConfigProvider.fromUnknown](../../effect-ts/references/config.md#install-providers-at-the-boundary) instead of reading the ambient environment.
- **Isolate parallel listener tests:** Give each real client/server test its own ephemeral loopback port (`port: 0` or a test server layer such as `BunHttpServer.layerTest`), and read the assigned port from the bound server address; never use a fixed port or share a server, mutable module state, or scratch directory across parallel tests. Stop the server and close clients in the test scope so ports and sockets release on success, failure, and interruption; cover disconnect and failure paths. Run the Bun server in a child process under Node Vitest; decode readiness and use the [actual bound address](../../effect-ts/references/rpc-http.md#ephemeral-port-proof).

## Module graph tests

Use [architecture-graph.test.ts](../../../../packages/opencode-directorate/test/architecture-graph.test.ts) and [architecture-policy.test.ts](../../../../packages/opencode-directorate/test/architecture-policy.test.ts) for resolved imports and boundaries. Run the policy suite for compiler changes and `bun run boundaries` for client isolation.
