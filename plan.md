# Effect-Native Refactor Analysis & Verification Hardening Report

This report synthesizes two waves of parallel `openai/gpt-6.2-sol#medium` subagents:

- **Wave 1 (5 subagents):** Analyzed the recent Directorate OpenCode refactoring sessions (`ses_dbc8798a6ffe…` through `ses_db7a2c0c9ffe…` and their child runs) alongside commits `22abf46a` → `caf16a37`.
- **Wave 2 (4 subagents):** Audited the live repo at `caf16a37` across **Linting**, **Typechecking & Effect LS**, **Testing & Mutation Controls**, and **Architecture / Packaging / Doc-Contract CI**.

---

## Part 1 — Categorized Semantic Intents from Previous Sessions

Across ~40 concrete refactors (cutting `src/` from 351 files / 38,041 lines to 217 files / 25,684 lines while migrating runtime and tests to Effect-native primitives), the extracted intents fall into **6 categories**:

| Category | Core Semantic Intent | Representative Evidence (Sessions & Commits) | How Discovered |
| --- | --- | --- | --- |
| **A. Effect-Native Concurrency, Sync & Lifetimes** | Replace ambient `globalThis`/`node:process` slots, raw `Promise.withResolvers`/queues, callback sets, `node:timers/promises`/`setTimeout`, ambient `crypto.randomUUID()`, and `Effect.gen` wrapper functions with named module owners + `Scope`, `Semaphore`, `Queue.sliding(1)`, `Latch`, `Deferred`, `FiberSet`, `Ref`, `TestClock`, `SecureRandom`, `Effect.fnUntraced`, and typed tagged errors. | `57d2ddc6`, `c048eff0`, `b142f849`, `999852a1` (`permits.ts`, `change-bulletin.ts`, `records/lease/`, `platform/pump/`, `platform/mailroom.ts`, 21 test files across 6 child sessions). | User asked for `@rc312/oxlint-rules`, rejected `node:process` workaround in favor of pure Effect services, and audited test timers/paths manually. `effect-tsgo` caught `unknownInEffectCatch` / `globalErrorInEffectFailure` / `missingEffectContext` during integration. |
| **B. Explicit State Machines & Lifecycle Scope** | Model concurrent lifecycles explicitly via `@xstate/effect` (`EffectActor`) instead of context boolean flags (e.g., `ReleaseAfterPlacement` → `placing.awaiting`/`placing.releasing`), keep linear/mutex work as plain Effect, keep job bodies & reply handles out of actor context, and retire obsolete promises (Ship, in-place refresh, foreign recovery, writer handover, unattended filing). | `22abf46a`, `999852a1` (`records/lease/machine.ts`, `review/binding/`, `review/machine/`, removal of 57 Ship modules & refresh/probe/wake). | Human complexity audit + Plannotator scope decision (“Let OpenCode deal with resuming agents/subagents”; review & recheck only; one snapshot per seal). |
| **C. Domain Typing, Schema Ownership & Branded Invariants** | Store facts once in domain/branded types (e.g., `Map<ClaimKey, ActivationId>` instead of dual holder+epoch string maps; typed `LaunchHint` under `CallId`), enforce Schema ownership at real boundaries while allowing private helper shapes, confine literal comparisons to `Brand.make`/`Schema.makeFilter`, preserve no-op object identity (`Schema.toEquivalence`, `region.ts`/`coverage.ts`), validate decoded IDs at ingress/journal boundaries, and permit structured rationale comments (`Why:`/`Invariant:`/`Compat:`/`Safety:`). | `4c5bb677`, `4a660bd5`, `999852a1`, `c048eff0` (`claims-table.ts`, `session-hints.ts`, `no-handwritten-object-type.ts`, `no-name-comparison.ts`, `no-comment.ts`, `station/heard.ts`, `records/journal.ts`). | User loosened over-strict AST lint rules while steering raw literal checks toward Effect brands; manual review caught duplicate maps, re-decoding, and missing `decodeId` guard. |
| **D. Module Architecture, Consumer-Owned Ports & Imports** | Separate navigation from coupling: flatten `src/` to domain slices while keeping one-way runtime bands (`review → features → seal → records → platform`), invert upward dependencies via consumer-owned `Context.Service` ports (`dispatch/ports.ts`, `review/session-ports.ts`, `host.ts`), standardize on autofixable `#*` source-rooted imports, and organize `platform/` into subdomains with real sibling facades and pure vocabulary leaves (`claims/claim-key.ts`) to break facade cycles. | `10587ede`, `e1cf744d`, `ce213346`, `54e9a533`, `83f48118`, `d1d96df5` (`module-boundaries.ts`, `prefer-source-imports.ts`, `platform/{claims,git,host,mailroom,station}/`). | User questioned `feature/` vs `seal/` and flat `platform/`; DDD + multi-model architecture reviews identified misplaced ports and facade cycles; `no-anonymous-table` influenced final module names. |
| **E. Packaging, Build & Host Boundaries** | Keep package-private `#` imports internal to bundled client artifacts (`dist/tui.js`, `dist/gui-experimental.cjs`), keep client entrypoints (`gui.ts`, `tui.ts`, `rpc.ts`) strictly on primitive contracts (`#settings/rpc.ts`), make local plugin activation opt-in, and separate same-module activation overlap from restart-upgrade + stored wire compatibility. | `a0aee9e9`, `e8b5d363`, `999852a1` (`vite.config.ts`, `test/package-contract.test.ts`, `test/release-pin.ts`, `opencode.jsonc`). | **Live TUI freeze** under OpenCode 2.4.4's Bun resolver on `#` imports (completely invisible to `tsc` and direct Node imports). |
| **F. Testing, Controls & Doc-Contract Alignment** | Synchronize tests on observable causal milestones rather than sleeps without masking assertion failures with timeouts; preserve teardown/interruption ordering; keep docs, skills, manifests, and `surface.json` aligned with the real product. | `b142f849`, `caf16a37` (`test/harness.ts`, `test/globals.ts`, `test/controls/`, `README.md`, `ARCHITECTURE.md`, `src/AGENTS.md`). | Mutation controls (`Q5`, `I3`, `D6`) caught scheduling/timeout bugs that green baselines missed; user requested README reconciliation. |

**Key meta-pattern:** Nearly every major improvement started from a **human review, live failure, or mutation control**, and was only _later_ partially automated. The four reports below close those exact gaps systematically.

---

## Part 2 — Tooling & Verification Improvement Reports

### 1. Linting & Autofixes (`oxlint.config.ts`, `tools/oxlint/`)

#### Quick wins from already-installed plugins

- **Built-in Oxlint restrictions (P0):** Configure `eslint/no-restricted-imports`, `eslint/no-restricted-globals`, and `eslint/no-restricted-properties` in `src/` and deterministic tests to immediately catch `node:timers/promises`, `setTimeout`/`setInterval`, `Promise.withResolvers`, and `Bun.sleep`/`sleepSync` (excluding explicit real-time subprocess/host helpers).
- **Unenabled `anti-slop-effect` & `anti-slop` rules already vendored:**
  - **P0 (`src/`):** `anti-slop-effect/no-test-code-in-src`, `anti-slop-effect/throw-in-effect-gen`, `anti-slop-effect/no-ordie-in-service-construction`.
  - **P1 (`src/` pilot):** `anti-slop-effect/no-manual-tagged-type`, `anti-slop-effect/no-static-effect-service-forwarders`, `anti-slop-effect/prefer-yield-service`, `anti-slop/no-reprovide-ambient-service`, `anti-slop-effect/no-unbounded-retry`, `anti-slop-effect/prefer-tagged-error-handling`, `anti-slop-effect/require-cause-when-narrowing`.
- **Selectable rules from `@rc312/oxlint-rules/strict` (P1 — pick individually, do NOT enable the whole preset):**
  - Useful selectively: `strict/effect-fn-naming-convention`, `strict/context-service-identifier-format`, `strict/prefer-schema-type-property` (has suggestion fix), `strict/no-or-die-on-try-promise`, `strict/no-promise-without-catch`, `strict/no-effect-runtime-as-never`.
  - **Do NOT enable `strict/no-exported-plain-effect-gen` as written** — it false-positives on exported Effect _values_ like `packages/opencode-directorate/src/records/state-root.ts:1-9`. Also keep vendored `anti-slop` (it has local `#`-import awareness in `no-service-constructor-imports` that the npm package lacks).
  - Note: `@xstate/effect@1.0.0-beta.3` ships **only** `xstate-effect/no-inline-effect` (already enabled).
- **Selective widening to `test/` (P1):** Widen `directorate/no-raw-time` to Effect-native test helpers, `directorate/no-target-outside-machine` to real machine-config fixtures, and `typescript/no-require-imports` to ESM production code.

#### Hardening existing `directorate/*` rules

1. **`module-boundaries.ts` (P0):**
   - Replace `source.text` regex scanning for `Context.Service`/`Layer` (vulnerable to comments, strings, and aliased imports) with resolved import/binding classification.
   - Share module-reference extraction with `prefer-source-imports.ts`: currently `module-boundaries` misses `ImportExpression`, `TSImportType` (`import(...)` / `typeof import(...)`), and `TSExternalModuleReference`.
   - Replace the client server-package **denylist** with an explicit per-client **allowlist** over the **reachable value graph** (covering bare Node builtins and requiring `import type` for allowed type-only host SDK references).
2. **`no-handwritten-object-type.ts` (P1):** Traverse from **exposed signatures** instead of export-ancestry checks — currently `type Hidden = { id: string }; export type Public = Hidden` escapes, while local temporary annotations inside exported function bodies can false-positive. Replace the generic-slot regex with per-member bound `TSTypeReference` checks, and check private data objects for `readonly` separately.
3. **`no-name-comparison.ts` (P1):** Resolve `Brand.make`/`Schema.makeFilter` bindings from `effect` imports instead of trusting bare callee spellings, and verify the predicate argument + nearest function boundary.
4. **`no-anonymous-table.ts` (P1):** Relax the brittle exact-filename normalization check (`no-anonymous-table.ts:484-499`) so explicitly named module tables / grouped tables (e.g., `claims-table.ts`, `change-bulletin.ts`) aren't rejected on naming trivia while keeping negative checks for unnamed factories and extra retained collections.
5. **`no-raw-time.ts` & `no-comment.ts` (P2):** Check explicit TS property signatures in `no-raw-time` before widening; reject empty `Why:`/`Invariant:` rationale prefixes in `no-comment`.

#### New custom rules & autofixes to build

| Priority / Effort | Rule | Intent | Scope & Fix |
| --- | --- | --- | --- |
| **P0 / S** | `directorate/no-native-wait` | Ban `Promise.withResolvers`, timers, `node:timers/promises`, `new Promise(r => setTimeout(…))` via resolved bindings/aliases | `src/` + Effect tests (exempt subprocess watchdogs/fixtures). **No autofix** (semantics vary across `Deferred`/`Latch`/`TestClock`). |
| **P0 / M** | `directorate/no-process-storage-slot` | Ban computed `Symbol`/`Symbol.for` slots and `Object.defineProperty`/`Reflect.set` on `process`/`node:process` | Both. **No autofix** (closes the workaround discovered in `ses_db7a2c0c9ffe`). |
| **P1 / M** | `directorate/prefer-effect-platform-service` | Flag `crypto.randomUUID` and `node:path` inside Effect callbacks | `src/` + Effect test helpers. **Suggestion** (`SecureRandom` / `Path.Path`). |
| **P1 / M** | `directorate/prefer-effect-fn` | Flag named functions whose body is solely `return Effect.gen(function* …)` (skip standalone Effect values) | `src/`. **Opt-in suggestion** for simple lexical arrows → `Effect.fnUntraced`. |
| **P1 / M** | `directorate/no-untyped-effect-error` | Flag `Effect.fail(new Error(…))`, raw-error `tryPromise` catch handlers, and exported `Effect<A, Error \| unknown, R>` | `src/`. **No autofix**. |
| **P1 / M** | `directorate/no-inline-machine-effect` | Close binding/alias gaps in `xstate-effect/no-inline-effect` (aliased `enq`/effect constructors) | Both. **No autofix**. |
| **P1 / M** | `directorate/no-manual-signal-registry` | Flag `new Set` holding function callbacks + returned delete-closure + invocation loop | `src/` (exempt queue-handle sets like `change-bulletin.ts`). **No autofix**. |
| **P1 / M-L** | `directorate/subdomain-boundaries` | Block cross-subdomain private imports in `platform/` and implementation → facade back-edges (including `import type`) | `src/`. **No autofix**. |
| **P2 / M** | `directorate/no-incidental-facade` | Block `export *` in slice entries and pure forwarding facades (exempt declared entries & `src/rpc.ts`) | `src/`. **No autofix**. |

**What linting should NOT enforce:** Concurrency/finalizer ordering, whether a boolean hides a statechart, branded wire compatibility, semantic port ownership, or bulk autofixes that alter interruption/retry/error channels.

---

### 2. Typechecking & `@effect/language-service` Diagnostics (`tsconfig*.json`, `effect-tsgo`)

#### Verified config behavior & zero-violation P0 upgrades

- **Plugin inheritance verified against installed `@effect/tsgo@0.74.4`:** `packages/opencode-directorate/tsconfig.json` **does** inherit omitted `plugins` options from `tsconfig.base.json` (`--showConfig` hiding plugin options is just a serialization artifact). That means `tsconfig.base.json` currently leaks `namespaceImportPackages: ["effect", "@effect/*"]`, which conflicts with the codebase's named barrel imports — **remove `namespaceImportPackages` from `tsconfig.base.json`** and explicitly document `"noUncheckedSideEffectImports": true`.
- **20 Effect LS rules pass with 0 violations across all 455 package files right now** and can be enabled immediately in `packages/opencode-directorate/tsconfig.json`:
  - **Whole package (`error`):** `unsafeEffectTypeAssertion`, `leakingRequirements`, `promiseAllInEffect`, `promiseRaceInEffect`, `globalErrorInEffectCatch`, `globalErrorInEffectFailure`, `unknownInEffectCatch`, `promiseInEffectSuccess`, `layerMergeAllWithDependencies`, `schemaClassMissingBrand`, `schemaNumber`.
  - **`src/**` override (`error`):** `abortControllerInEffect`, `cryptoRandomUUIDInEffect`, `extendsNativeError`, `globalFetchInEffect`, `globalRandomInEffect`, `globalTimersInEffect`, `newPromise`, `processEnvInEffect`, `serviceNotAsClass`.
  - Also add `"effectFn": ["span", "untraced"]` so editor quick-fixes offer `Effect.fnUntraced`, and add `../oxlint.config.ts` to `tools/tsconfig.json` so `check:tools` typechecks the root lint config.

#### Measured Wave 2 diagnostics & TS compiler flags

| Check | Current repo hits | Action |
| --- | --: | --- |
| `effectTryWithoutCatch` (`src/`) | **1** (`src/platform/process-identity.ts:10`) | Type ESRCH vs inconclusive probe, then promote to `error`. |
| `globalDateInEffect`, `globalJsonInEffect` (`src/`) | **2 each** | Convert lease `utimes` `Date`s via `DateTime` and type launch-summary JSON codec, then promote to `error`. |
| `missingConcurrencyOption` (`src/`) | **11** | Add explicit `{ concurrency: 1 }` (quick-fixable) if explicit ordering is desired. |
| `anyUnknownInErrorContext` (`src/`) | **22** (95 total) | Narrow `platform/station/duties.ts` & host adapter error channels, then enable in `src/`. |
| `noPropertyAccessFromIndexSignature` | **9** in `src/` (101 total) | Schema/type known fields & bracket dynamic lookups, then enable in `tsconfig.base.json`. |
| `noImplicitReturns` | **27** | Audit fallthrough returns in dispatch settlement & ledger transitions, then enable. |
| `allowedExperimentalApis` / `allowedUnstableApis` | Global in package `tsconfig` | Scope overrides per-file (e.g., `Zip` → `src/records/archive.ts`, `Arbitrary` → `test/`). |
| `apiStabilityLeak` / `deterministicKeys` | **314** / **47** | Do not enable repo-wide; keep `deterministicKeys` off (its formula conflicts with `directorate/*` runtime service keys); audit `apiStabilityLeak` only on published entrypoints. |

- **Test the Effect diagnostic gate itself:** Existing compile controls run stock TypeScript; add a patched `effect-tsgo` witness testing `unknownInEffectCatch`, `globalErrorInEffectFailure`, `missingEffectContext`, and confirming a suggestion (`schemaClassMissingBrand`) exits non-zero.

#### Type-aware policy checks (extend `test/typescript-project.ts` in `--suite policy`)

1. **Resolved runtime/type module graph + unused slice-entry exports:** Detect eager value SCCs, type-only back-edges into registered facades, and slice-entry runtime re-exports with zero production consumers.
2. **Symbol-resolved port & Layer verification:** Verify consumer port ownership, Layer provider conformance, and that `Scope.Scope` never leaks outside scope-owning APIs.
3. **Boundary brand & deep-readonly audit:** Verify claim/lease tables, ports, persisted schemas, and machine contexts preserve canonical brands and disallow mutable `Map`/`Set`/arrays behind aliases.
4. **Symbol-origin ambient capability & client signature audit:** Detect aliased/destructured `Date`/`setTimeout`/`crypto`/`process` without flagging shadowed locals, and walk resolved signatures of `gui.ts`/`tui.ts`/`rpc.ts` for transitive server types.

#### Type-level domain modeling upgrades in `src/`

- **`src/platform/claims/claim-key.ts:16-27` & `claims.ts`:** Make the generic `(family, id: string)` constructor private; expose `reviewClaim(SealId)` / `bindingClaim(SessionId)`; return validated family IDs from `claimedUnsafe`.
- **`src/platform/mailroom/request-failures.ts`:** Separate `MailroomClosed` from per-claim failures and eliminate the empty-string holder sentinel on `ClaimContested`.
- **`src/records/lease/holding.ts:118`:** Introduce a branded `LeaseTokenSchema` (same wire string) so lease tokens cannot be swapped with roots, claims, or activation IDs.
- **`src/platform/station/taps.ts`:** Keep `HostLocationKey` branded instead of degrading to `string`.
- **`src/dispatch/ports.ts` & `src/review/session-ports.ts`:** Expose `ReadonlySet<SealId>`, readonly function properties, and narrow error channels.
- **`src/composition.ts` & `src/index.ts:100-123`:** Add explicit compile-time Layer service-satisfaction assertions (`Exclude<RequiredServices, Layer.Success<typeof layer>>` is `never`).

---

### 3. Testing, Concurrency Verification & Mutation Controls (`packages/opencode-directorate/test/`)

#### Reusable Effect-native test harness primitives (replacing fixed `yieldNow` loops)

1. **Scoped checkpoint & gate:** Named entry/witness capture + explicit release with _release_ vs _cancel_ teardown policies. **First fix:** `test/harness.ts:130-178` + `test/blackbox/event-bus.ts:38-43,98-115` — currently `orTestEnd` can turn teardown into a successful hold and acknowledge a held event; give held event delivery an explicit cancellation outcome and never acknowledge a teardown-cancelled pull.
2. **Virtual deadline witness:** Pair `TestClock.layer()` with a test-only `Clock.sleep` registration witness (installed `TestClock` has no public pending-sleeps API), advance to `deadline - 1`, assert pending, then cross and assert the typed result.
3. **Bounded checkpoint & live-I/O watchdog:** Replace `settleOnClock`'s silent raw-promise fallback (`test/harness.ts:268-353`) with a labeled harness failure reporting checkpoints seen, open gates, and fiber/child state.
4. **Scoped resource & boundary call witnesses:** Wrap `FileSystem` and `Host` services to assert exact write/rename/remove and `session.get` call counts.

#### Closing 7 concrete coverage gaps surfaced in the sessions

1. **I3 release-before-announce order (`test/inmemory-runtime/mailroom.ts:1536-1562`):** Wrap `ChangeBulletin.announce` to assert holder absence _at publication time_ (before delegating), and add an order-inversion mutant alongside I3.
2. **Station ID-less events (`test/inmemory-runtime/station-tap.ts`):** Send two distinguishable routable events without IDs, assert both reach `applyEvent` and neither shares a dedup slot, plus a mutant mapping missing IDs to a shared key.
3. **Records loose-file retry exhaustion (`src/records/reads.ts:99-130`, `test/records-store/records-journal.test.ts:731-780`):** Script writes _between_ seal and ledger reads on all 3 attempts. **Live gap found:** `Records.open` currently returns the last attempt's potentially mixed-generation pair labeled with the _after_ version on exhaustion — decide and pin that contract (prefer a typed retryable failure) with controls.
4. **Observation structural equality vs phase transitions (`src/review/observation.ts:191-208`):** Assert zero emissions for an equal-but-independently-decoded seal with bumped store version, then `normal → drain → locked` on unchanged seal data, with separate mutants for reference-only and seal-only comparison.
5. **Q5 / Z1 / 30s timed-close checkpoints (`test/records-lease.test.ts:1523-1644`, `test/inmemory-runtime/mailroom.ts:1207-1257`):** Replace Q5's scheduler yield with named checkpoints and assert the first retain/wait decision _before_ blocking joins; assert Z1 zero-vacate on first release and one vacate on last release; add an early-release mutant for timed-out Mailroom close.
6. **Coverage no-op write count & duplicate host lookup:** Count actual storage writes on idempotent `directorate_coverage` / diff-page calls (`coverage.ts`, `region.ts`) and assert a single `session.get` in `SessionRouting.active` (`src/seal/session-routing.ts:98-121`) with a mutant re-introducing the second lookup.
7. **Same-module overlap vs restart-upgrade separation:** Distinguish applying tap identity in same-module Station overlap tests; move non-compatibility inspection/stuck-worker tests out of `test/reload-overlap.test.ts` and rename it to match the actual restart-upgrade contract.

#### Hardening mutation controls, `changed.ts`, `globals.ts`, and host boundary smoke

- **Controls (`test/controls/run.ts`):** Migrate sensitive guards from brittle Bun title / error-message substrings (e.g., D5 pinning `"Missing expected rejection"`) to stable case + assertion IDs; distinguish watchdog timeout vs unrelated assertion vs assertion-then-stuck-teardown in the reporter.
- **Selection (`test/changed.ts`):** Resolve `#` aliases from `package.json` instead of hardcoding, fail/conservatively select on unresolved local edges, and validate `changed.ts` discovery against `planRun` (`test/run.ts`).
- **Leak checks (`test/globals.ts`):** Record holder/tap/listener multiplicity before cleanup, run all leak checks even after a prior failure, and add self-tests per table family.
- **OpenCode TUI & server boundary smoke (`test/package-contract.test.ts`):**
  1. **Fast packed TUI worker:** Unpack tarball into an isolated consumer and run a fresh Bun worker with a simulation of the OpenCode 2.4.4 Bun resolver hook (verified with an unbundled `#`-import negative fixture).
  2. **CI pinned real-host smoke:** Run packed candidate under OpenCode 2.4.4 in an isolated PTY asserting configure command interactivity + process-group cleanup.
  3. **Server hot-watch smoke:** Modify a transitive `#`-imported file under local watch to verify reload behavior.

---

### 4. Architecture Graph, Packaging & Doc-Contract Automation (`tools/`, `vite.config.ts`, `docs`)

#### Live issues & drift already present at `caf16a37`

1. **Active facade back-edge:** `packages/opencode-directorate/src/platform/mailroom.ts:38` → `src/platform/mailroom/keyed-actor-family.ts:9` imports `ActivationRuntime` back from the facade.
2. **Desktop CJS scan blind spot:** `Bun.Transpiler.scan()` returns **zero imports** for `dist/gui-experimental.cjs` even though it contains three `require()` calls — an ESM-only scan misses Desktop externals.
3. **Unused production slice-entry re-export:** `readHostSessionActivity` at `src/platform/platform.ts:75-93` is only consumed by `test/pure-platform/host-activity.ts`.
4. **External lint-plugin firing gap & peer drift:** `@rc312/oxlint-rules@0.2.0` declares an exact `oxlint@1.88.0` peer while the repo runs `1.96.0`, and `test:tools` does not run Oxlint CLI against root `oxlint.config.ts` to prove `effect-starter/no-global-this-or-declare-module` and `xstate-effect/no-inline-effect` actually fire.
5. **Live doc / manifest / skill drift:**
   - `packages/opencode-directorate/THEME.md:18` still advertises retired `/directorate-ship`.
   - `package.json:10` and `turbo.json:19-22` define a `dev` task that `packages/opencode-directorate/package.json` does not implement.
   - `.agents/skills/effect-ts/SKILL.md:127-130` says _"Do not introduce `#` aliases"_ (contradicting `src/AGENTS.md:175-177`), states LS suggestions exit `0` (contradicting `ignoreEffectSuggestionsInTscExitCode: false`), and advertises Effect `4.1.2` vs catalog `4.1.0`.

#### Automation gates to add

- **Single resolved `src/` module-graph gate:** Fail on eager runtime SCCs, type-only back-edges into registered facades, cross-subdomain private imports (after explicitly classifying shared seams like `platform/host/records.ts`), wildcard/forwarding facades, and dead production slice-entry exports.
- **Emitted-bundle & clean tarball gate:** Enforce exact per-client external allowlists across ESM `import`, CJS `require`, and dynamic `import()` (`tui.js`: `effect`, `@opencode/plugin/rpc`; `gui-experimental.cjs`: those + `@opencode/plugin/gui`), inspect Vite/Rolldown chunk module IDs during build to reject _inlined_ server modules, and run a clean CI pack without `dist/` to verify `prepack`, zero `catalog:` leaks, and every exported path + bundled agent/skill asset.
- **External lint-rule firing sentinel (`tools/test-tools.ts`):** Run installed `oxlint` with root `oxlint.config.ts` on clean + violating fixtures asserting exact diagnostic IDs for both `@rc312/oxlint-rules` and `@xstate/effect`.
- **Executable doc/surface/skill contract gate:** Join documented slash commands against `test/stored/surface.json` + client commands (`directorate-configure`); verify documented `bun run` scripts resolve to real workspace scripts; join `ARCHITECTURE.md` / `src/AGENTS.md` machine tables against the compiler machine inventory (including file paths); validate structured policy blocks in `.agents/skills/effect-ts` against repo config.

---

## Part 3 — Unified Priority Roadmap

| Priority | Edit Loop (seconds) | `bun run check` (pre-handoff) | `bun run ci` (pre-merge gate) |
| --- | --- | --- | --- |
| **P0 (Immediate, high ROI)** | • Enable the 20 zero-violation `@effect/language-service` diagnostics + remove `namespaceImportPackages` from `tsconfig.base.json`.<br>• Add `eslint/no-restricted-{imports,globals,properties}` for timers/`Promise.withResolvers` + `anti-slop-effect/{no-test-code-in-src,throw-in-effect-gen,no-ordie-in-service-construction}`.<br>• Add `directorate/no-native-wait` & `directorate/no-process-storage-slot`. | • Fix `module-boundaries.ts` (resolved bindings, shared `TSImportType`/`ImportExpression` extraction, client allowlist).<br>• Add external lint-rule firing sentinels (`@rc312/oxlint-rules`, `@xstate/effect`) to `test:tools`.<br>• Enforce exact ESM + CJS external allowlists & zero `#` imports on `dist/tui.js` + `dist/gui-experimental.cjs`.<br>• Fix event-bus `orTestEnd` teardown, `I3` publication-time witness, `Q5`/`Z1`/timed-close checkpoints, Station ID-less mutant, and decide/pin `Records.open` exhaustion contract.<br>• Add fast doc-contract check (commands, scripts, links, `THEME.md` `/directorate-ship`, skill `#`-import reconciliation). | • Clean-staging `pack` verifying `prepack`, all exported paths, assets, and zero `catalog:` ranges.<br>• Patched `effect-tsgo` diagnostic witness proving Effect errors and suggestions fail exit code.<br>• Failure witnesses for each new gate. |
| **P1 (Next wave)** | • Harden `no-handwritten-object-type`, `no-name-comparison`, `no-anonymous-table`.<br>• Build `prefer-effect-platform-service`, `prefer-effect-fn`, `no-untyped-effect-error`, `no-inline-machine-effect`, `no-manual-signal-registry`.<br>• Clean up & enable Wave 2 Effect LS rules (`effectTryWithoutCatch`, `globalDateInEffect`, `globalJsonInEffect`, `anyUnknownInErrorContext`) and `noPropertyAccessFromIndexSignature`.<br>• Complete domain brands (`ClaimKey` constructors, `LeaseTokenSchema`, `HostLocationKey`, `ClaimContested`, composition Layer assertions). | • Resolved `src/` graph gate (runtime SCCs, facade type back-edges after fixing `mailroom/keyed-actor-family.ts`, subdomain privacy).<br>• Packed TUI Bun-resolver-hook worker + negative `#`-import fixture.<br>• Coverage write-count, `SessionRouting` single-lookup, and observation equality/phase controls.<br>• Stable case/assertion IDs in mutation controls; split overlap vs restart suites. | • Pinned OpenCode 2.4.4 real-host PTY smoke test.<br>• Compiler machine-inventory join against `ARCHITECTURE.md` / `src/AGENTS.md`.<br>• Policy-shard type-aware checks (Layer/port ownership, deep-readonly/brand boundary audit, client signature leak check). |
| **P2 (Polish)** | • `directorate/no-incidental-facade`, `no-raw-time` TS property signatures, `no-comment` empty-prefix check.<br>• Scope `allowedUnstableApis` / `allowedExperimentalApis` per-file. | • Unused production slice-entry export reporting (trim `readHostSessionActivity` from `platform.ts`).<br>• Full resource-multiplicity leak checks in `test/globals.ts` + `changed.ts`/`planRun` discovery parity. | • Server transitive `#`-import hot-watch smoke test.<br>• Expanded seeded lifecycle schedules for marker-compare, precommit/postcommit cancel, and journal/retire ordering. |

Let me know which P0 batch you'd like to tackle first (for example: the zero-violation `tsconfig` + lint quick wins, the doc/skill/bundle contract fixes, or the `I3`/`Q5`/`Records.open`/event-bus test hardening).
