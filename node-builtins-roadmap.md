# Roadmap: Replacing `node:*` Imports in Tests with Effect-Native & Bun Utilities + Codebase Guardrails

**Baseline:** commit `348d5f41` (`sem/integration`)  
**Verified against:** Effect `4.1.0`, `@effect/platform-node` `4.1.0`, Bun `1.4.5`, Oxlint `1.96`, Node `24.23.0`  
**Scope:** `packages/opencode-directorate/test/` (256 JS/TS files) + lone `node:*` import in `packages/opencode-directorate/src/records/lease/file.ts`  
**Out of scope:** `tools/**` (intentionally runs Oxlint `RuleTester` suites under `node --test` via `tools/test-tools.ts`), `.agents/**`, and `tools/oxlint/anti-slop/**`.

---

## 1. Semantic Intent

Raw `node:*` imports in `packages/opencode-directorate/test/` are not merely a stylistic import preference. Across the suite, they represent **four recurring architectural problems**:

1. **Split worlds (Effect service virtualization bypass):** Production already injects `FileSystem`, `Path`, `ChildProcessSpawner`, and crypto (`src/platform/platform.ts:107–133`). Yet tests execute **241+ raw `node:fs`/`node:path` calls directly inside Effect callbacks** and spawn Git/crypto outside injected layers. Crucially, _replacing `readFileSync` with `Bun.file` inside an `Effect.gen` still violates this intent_—it trades a Node bypass for a Bun bypass.
2. **Un-owned resource lifetimes (leaking temp directories & blocking fibers):** The suite contains **67 `mkdtemp*` sites**, including **11 with zero cleanup owner** (leaking scratch directories on every run), **23** manual `finally { cleanup() }` call sites in `records-lease.test.ts`, and acquire/populate race windows (`mailroom-pump-disposition.test.ts:128–147`) where a write error leaks the directory before release registration.
3. **Copy-pasted host plumbing in leaf tests:** Because `test/harness.ts`, `test/git-fixture.ts`, `test/review-support.ts`, and `test/plugin-support.ts` expose raw string paths, synchronous callbacks, and even re-exported `node:fs` functions, leaf tests repeatedly import `node:child_process`, `node:fs`, `node:os`, `node:path`, `node:url`, and `node:crypto` for identical setup boilerplate.
4. **Effect failure contract erosion at assertion boundaries:** Many `assert.rejects(run(...))` and schema-validation `assert.throws` calls flatten typed Effect failures, defects, and interruptions into untyped Promise rejections instead of asserting `Effect.exit` / `Effect.result` / `Schema.decodeUnknownResult`.

```mermaid
flowchart LR
    Runner["Bun test or CLI runner"] -->|"owns test lifetime & runner setup"| Scope["Effect Scope & Test Layers"]
    Scope -->|"provides live or memory services"| Behavior["Directorate behavior under test"]
    Runner -->|"selects host runtime"| Probe["Compatibility / sandbox probe"]
    Probe -->|"uses exact host primitive"| Adapter["Named Node boundary"]
```

### Decision Matrix: Effect-Native vs. Bun/Web vs. Named Node Boundary

| Tier | When to Use | Directorate Examples |
| --- | --- | --- |
| **Effect-native** (`FileSystem`, `Path`, `effect/process`, `SecureRandom`, `Stream`, `Scope`, `Clock`, `Exit`/`Result`) | The operation participates in behavior under test, must share injected/fake layers with production code, or owns a resource/fiber/process lifetime beyond one call. Real disk/OS tests still belong here through live layers (`NodeFileSystem`, `NodePath`, `NodeChildProcessSpawner`). | Scoped scratch roots (`makeTempDirectoryScoped`), workspace I/O inside `Effect.gen`, cancellable/group-owned children (`ChildProcess.make` + spawner), wire line framing (`Stream.splitLines`), `Clock`/`TestClock`, `Deferred`/`Latch`, `Effect.exit` / `Effect.result`. |
| **Bun / Web Standard** (`bun:test`, `Bun.spawn*`, `Bun.file`/`write`, `Bun.CryptoHasher`, `Bun.inspect`, `import.meta.dirname`, `Bun.fileURLToPath`, `Bun.pathToFileURL`, `crypto.randomUUID()`) | The operation is runner-side setup, pre-install bootstrap, pure synchronous fixture plumbing, or an independent verification oracle outside Effect workflows. | Sync Git setup (`Bun.spawnSync`), package-contract subprocess runner (`Bun.spawn`), independent SHA-256 expected-value oracles (`Bun.CryptoHasher`, avoiding circular testing with `src/platform/hash.ts`), URL/path conversions, standalone Bun workers. |
| **Named Node Boundary** (explicit `(file, module, named-import)` allowlist) | A specific foreign object, OS/filesystem contract, or host runtime primitive has no faithful Effect or Bun equivalent. | `node:assert/strict` (test assertion protocol), `node:os` `hostname` in `src/platform/process-identity.ts`, `node:child_process` `ChildProcess` + `node:events` `once` in `test/typescript-project.ts`, `node:module` `isBuiltin` in `tui-resolver.mjs`, `node:async_hooks` `AsyncLocalStorage` in `hook-bounds.test.ts`, `node:vm` `runInThisContext` in `gui-bundle.ts`, and narrow `fs`/`os` adapters for `verbatimSymlinks` / `ctimeNs` / `devNull` / `availableParallelism`. |

---

## 2. Baseline Audit Inventory (`348d5f41`)

### Summary by Module (`packages/opencode-directorate/test/` + `src/`)

| Module | Importing Files (Parsed) | Target End State |
| --- | --: | --- |
| `node:assert/strict` | 161 (3,844 calls) | **Keep** as assertion protocol; migrate ~51 Effect `assert.rejects(run(...))` & schema `assert.throws` sites to `Effect.exit` / `Effect.result` / `Schema.decodeUnknownResult` |
| `node:path` | 87 (931 calls; 133 in Effect) | Effect `Path` inside Effects; narrow sync adapter only for outer tooling/harness |
| `node:fs` | 69 value + 1 type (108+ calls in Effect) | Effect `FileSystem` / `makeTempDirectoryScoped` / `MemoryFs` + `Bun.file`/`Bun.write`/`Bun.Glob` at runner edges; narrow adapter for `verbatimSymlinks`, `ctimeNs`, copy filters, hard links |
| `node:fs/promises` | 5 | Replace with Effect `FileSystem` or `Bun.file`/`Bun.write` |
| `node:os` | 44 (`test/`) + 1 (`src/`) | Move `src/` `hostname` to `src/platform/process-identity.ts`; remove 64 `tmpdir()` calls via `makeTempDirectoryScoped` / test scratch helper; retain exact allowances for `devNull`, `availableParallelism`, and OS-level `hostname` witnesses |
| `node:child_process` | 19 (incl. 1 generated string) | Replace **18/19** via shared checked `Bun.spawnSync` / `Bun.spawn` & `effect/process`; retain exact `ChildProcess` allowance in `test/typescript-project.ts` |
| `node:url` | 11 | Replace **11/11** (`import.meta.dirname`, `new URL(..., import.meta.url)`, `Bun.fileURLToPath`, `Bun.pathToFileURL`) |
| `node:crypto` | 9 | Replace **9/9** (`Bun.CryptoHasher`, `crypto.randomUUID()`, case-local IDs / `SecureRandom`, `Random.nextIntBetween`) |
| `node:util` | 4 | Replace **3/4** (`promisify` gone with `Bun.spawn`; `inspect` → `Bun.inspect`); retain optional `parseArgs` allowance in `test/run.ts` |
| `node:readline` | 2 | Replace **2/2** with shared Effect `Stream.fromReadableStream` + `decodeText` + `splitLines` |
| `node:stream` | 1 | Replace **1/1** (only existed to feed `Readable.fromWeb` into `readline` in `wire/revisions.ts`) |
| `node:module` | 2 | Replace `createRequire` in `native-compiler-lifecycle.test.ts` with two anchored `Bun.resolveSync` calls; retain `isBuiltin` in `test/package-fixtures/tui-resolver.mjs` |
| `node:events` | 2 | Replace `once` in `overlap/stuck-worker.ts` with `child.exited` + `child.signalCode`; retain `once` in `test/typescript-project.ts` |
| `node:vm` | 1 | Retain `runInThisContext` in `test/gui-bundle.ts` (CJS evaluator with injected host `require` allowlist) |
| `node:async_hooks` | 1 | Retain `AsyncLocalStorage` in `test/plugin-core/hook-bounds.test.ts` (Promise-to-Effect per-invocation bridge) |

### Leaking Temp-Directory Sites Identified (11 Sites with No Cleanup Owner)

All paths relative to `packages/opencode-directorate/test/`:

- `git-tools/platform-git.test.ts:55,63`
- `records-store/records-export.test.ts:84`
- `records-store/records-find.test.ts:38`
- `records-store/records-journal.test.ts:47`
- `records-store/settings-store.test.ts:42`
- `records-store/records-fixes.test.ts:54,169,197,295,997`

Plus high-boilerplate manual cleanup sites:

- `records-lease.test.ts:69–77` (**23** caller `finally { cleanup() }` blocks)
- `review-services/review-capture-commit.test.ts:56–94` and `dispatch-services/mailroom-pump-disposition.test.ts:132–145` (hand-wrapped `mkdtempSync`/`rmSync` inside Effect resource helpers; `mailroom-pump-disposition` also writes inside acquisition before release registration)

---

## 3. Empirically Verified Traps & Constraints (Do Not Regress)

Every item below was verified by live probes against installed packages; migration tracks MUST respect these invariants:

1. **Do NOT mechanically convert `node:assert/strict` to `bun:test` `expect()`:**
   - **Controls reporter breakage (`test/controls/reporter.ts`):** On Bun `1.4.5`, `expect(1).toBe(2, marker)` silently drops the message; `expect(1, marker).toBe(2)` emits JUnit type `Error` (not `AssertionError`), breaking stable `[assert:<id>]` pins (e.g., D5) and nested recovery inside `Effect.tryPromise`.
   - **TypeScript narrowing:** Removing `assert.ok` / `equal` / `fail` narrowing signatures produces **487 compiler diagnostics across 87 files** (Bun's `toBeDefined`/`toBe`/`fail` return `void`, not `asserts value` / `never`).
   - **Property shrinking & strict semantics:** `test/machine-protocol/policy/review.ts:119–140` checks `error instanceof assert.AssertionError`. Bun's `toEqual` equates `{ x: undefined }` with `{}`, `toStrictEqual` accepts null-prototype vs. plain objects, and `.toThrow({ code: "ENOENT" })` fails.
2. **Effect `4.1.0` API specifics:**
   - Process module is **`effect/process`** (not `effect/unstable/process`); already allowlisted for `test/**` in `packages/opencode-directorate/tsconfig.json:127–149`.
   - `FileSystem.copy` lacks `verbatimSymlinks` (`test/git-fixture.ts:124–126`) and copy filters (`test/controls/run.ts:254–271`).
   - `File.Info` exposes optional `Date` timestamps and **no `ctimeNs`** (`test/cached-git-spawner.ts:106–112` requires both `mtimeNs` and `ctimeNs` via `bigint` stat).
   - `NodeChildProcessSpawner` maps signal exits to `PlatformError`, so raw signal-code witnesses (`overlap/stuck-worker.ts`) should use `Bun.spawn` (`child.exitCode === null`, `child.signalCode === "SIGTERM"`, default `detached: false` so outer process-group cleanup still reaps grandchildren).
   - `Path.Path` has no `delimiter`; `Equal.equals` caches object-pair results and equates `-0`/`0`; `Effect.result` can discard concurrent interruption (use `Effect.exit` / `runPromiseExit` when interrupt exclusivity matters).
3. **Bun `1.4.5` API specifics:**
   - No native drop-in for sync file read/write, `mkdtemp`, standalone `mkdir`, recursive `rm`, `realpath`, `path.join`/`resolve`, or `parseArgs`.
   - `Bun.file(p).exists()` returns **`false` for directories**.
   - `Bun.write(p, data)` creates missing parent directories by default; pass `{ createPath: false }` when missing parents must fail.
   - `Bun.spawnSync` default `env` does **not** inherit post-launch `process.env` mutations—pass `env: process.env` explicitly when current env inheritance is required.
   - `Bun.spawn` `maxBuffer` terminates the child but still delivers already-buffered output.
4. **Oxlint `1.96` `eslint/no-restricted-imports` limitations:**
   - `group: ["node:*"]` **misses** `node:assert/strict` (requires `regex: "^node:"`), misses bare built-ins (`fs`, `fs/promises`, `path/posix`), duplicates diagnostics when combined with per-path messages, and forces whole-file `"off"` overrides instead of named-import allowances. Therefore, enforce the policy via a dedicated `directorate/no-node-builtins` rule.
5. **Runner & bootstrap boundaries (check launch site, not file extension):**
   - `tools/ci.ts:4,20–25` calls `resolveBunCache` from `test/wire/revision.ts` **before `bun install`**—split `resolveBunCache` into a dependency-free module before introducing any top-level Effect import in `test/wire/revision.ts`.
   - `test/wire/revisions.ts:33–44` copies an explicit adapter file list into the frozen historical (`v0.2.2`) worktree—any new helper imported by `test/wire/worker.ts` must be added to that copy list.
   - `test/package-fixtures/tui-resolver.mjs` and `server-activation.mjs` run under **Bun**, not Node; the real Node subprocess is `loadAlone` at `test/package-contract.test.ts:1066–1109`.
   - Keep `tools/**` outside the package builtin rule because `tools/test-tools.ts` intentionally invokes `node --test` for Oxlint `RuleTester`.

---

## 4. Target Guardrail Architecture (4 Layers)

### Layer 1 — Pit-of-Success Test Primitives

Make the right path shorter than importing `node:*`:

1. **`packages/opencode-directorate/test/scratch.ts`:**
   - `makeScratchDir(prefix, options?: { realPath?: boolean; directory?: string })`: Effect helper backed by `FileSystem.makeTempDirectoryScoped` (+ optional `fs.realPath`), acquiring the directory before any seeding so setup failures always clean up.
   - `makeTestDir(prefix, options?: { realPath?: boolean })`: synchronous/Bun helper for non-Effect `bun:test` cases that registers `onTestFinished` cleanup immediately upon acquisition.
   - Remove raw `node:fs` re-exports from `test/review-support.ts`.
2. **`packages/opencode-directorate/test/process.ts` + `test/git-fixture.ts`:**
   - Checked `runSync` / `probeSync` / `inheritSync` wrappers on `Bun.spawnSync` (explicit `env: process.env`, clear error messages containing argv/status/stderr).
   - Checked `runAsync` wrapper on `Bun.spawn` (concurrent stdout/stderr draining, timeout, stderr diagnostics for `package-contract.test.ts`).
   - Expose common fixture Git helpers (`gitInit`, `gitCommitAll`, `gitWorktreeAdd`, `gitStdout`) from `test/git-fixture.ts` so leaf tests stop importing `node:child_process`.
3. **`packages/opencode-directorate/test/wire/lines.ts`:**
   - Shared incremental line reader built on `Effect` `Stream.fromReadableStream` → `Stream.decodeText()` → `Stream.splitLines`, consumed by both `test/wire/worker.ts` (`Bun.stdin.stream()`) and `test/wire/revisions.ts` (`child.stdout`), and listed in `revisions.ts`'s historical adapter copy list.
4. **`packages/opencode-directorate/src/platform/process-identity.ts`:**
   - Add `hostname: Effect.Effect<string>` (or field on `ProcessIdentity`) sourced from `node:os` `hostname()` inside the live adapter, so `src/records/lease/file.ts` drops its `node:os` import and simulated lease tests can inject deterministic hostnames.

### Layer 2 — Two Complementary Oxlint Rules (Zero Disable Comments)

1. **New `directorate/no-node-builtins`** (`tools/oxlint/directorate/rules/no-node-builtins.ts` + `.test.ts`, registered in `tools/oxlint/directorate/index.ts`, enabled in `oxlint.config.ts` on `packages/opencode-directorate/{src,test}/**/*.{ts,tsx,mts,cts,js,mjs,cjs}`):
   - Uses `isBuiltin` / canonical builtin resolution to catch **both** `node:*` subpaths (`node:fs/promises`, `node:assert/strict`) and **bare** Node built-ins (`fs`, `path/posix`, `child_process`, etc.) without false-positiving on third-party packages (`fs-extra`) or bare `"test"`.
   - Inspects static imports, re-exports, literal dynamic `import(...)`, literal `require(...)`, `process.getBuiltinModule(...)`, and genuine `import type` (respecting `verbatimModuleSyntax` so `import { type T }` is never falsely treated as erased).
   - Emits **capability-specific replacement messages** guiding agents directly to Effect services, `test/scratch.ts`, `test/process.ts`, or Bun/Web built-ins.
   - Enforces a single declarative **exact allowance table** keyed by `(relativePath, canonicalModule, allowedNamedImports | "default", reason)`:
     - Allows `node:assert/strict` (default import) across `packages/opencode-directorate/test/**`.
     - Allows exact named imports only for the justified boundaries in §2/§4 (e.g., `src/platform/process-identity.ts` → `node:os` `["hostname"]`). Never allows `import *` or unlisted members on an allowlisted file.
     - During P0–P1 rollout, supports an explicit, shrinking **ratchet baseline** keyed by exact `(file, canonicalModule)` so no new `node:*` import can ever be introduced in any file, and each migration commit deletes its completed baseline entries.
   - Independent of `directorate/no-native-wait` so the timer-override files (`test/overlap/stuck-worker.ts`, `test/controls/harness.test.ts`) remain covered.

2. **Expand `directorate/prefer-effect-platform-service`** (`tools/oxlint/directorate/rules/prefer-effect-platform-service.ts`, widened in `oxlint.config.ts` from `src/**` + `test/xstate-effect/**` to `packages/opencode-directorate/test/**`):
   - Extend detection inside recognized Effect callbacks beyond `node:path` and `randomUUID` to also catch:
     - Direct `node:fs` / `node:fs/promises` calls (`readFileSync`, `writeFileSync`, `mkdirSync`, `mkdtempSync`, `rmSync`, `existsSync`, `readdirSync`, etc.) → use `FileSystem.FileSystem`.
     - Direct `node:child_process` calls → use `effect/process` `ChildProcessSpawner`.
     - Direct **`Bun.file` / `Bun.write` / `Bun.spawn` / `Bun.spawnSync`** inside Effect callbacks → prevents silently replacing a Node bypass with a Bun bypass inside Effect workflows.

### Layer 3 — Policy Tests, CLI Sentinels, TypeScript & Docs

- **Oxlint rule & sentinel tests (`tools/oxlint/directorate/rules/no-node-builtins.test.ts`, `tools/oxlint-sentinels.test.ts`):** Test prefixed/bare built-ins, subpaths, re-exports, dynamic `import()`, literal `require()`, `process.getBuiltinModule()`, `import type` vs inline `import { type T }`, `.mjs` fixture enforcement, and non-interference with `no-native-wait` overrides.
- **Stale-allowance / stale-baseline check:** Add a policy check (in `tools/oxlint-sentinels.test.ts` or `packages/opencode-directorate/test/architecture-policy.test.ts`) that fails if any entry in the `no-node-builtins` allowance table or ratchet baseline no longer matches an actual import in that file—preventing zombie exemptions.
- **TypeScript (`packages/opencode-directorate/tsconfig.json`):** Keep `effect/process` allowlisted in `test/**` and retain `types: ["node", "bun"]`.
- **Docs (`packages/opencode-directorate/test/README.md`, `packages/opencode-directorate/src/AGENTS.md`, `AGENTS.md`):** Document the Effect-vs-Bun-vs-Node selection table, `test/scratch.ts` and `test/process.ts` recipes, the `ProcessIdentity` live adapter rule, and why `node:assert/strict` is retained alongside `Effect.exit`/`Effect.result`.

---

## 5. Phased Execution Plan (Parallelizable Waves, Green CI at Every Commit)

### Wave P0 — Stop the Bleeding, Land Helpers & Lock the Ratchet

| Track | Scope & Files | Exit Criteria |
| --- | --- | --- |
| **P0-A: `ProcessIdentity` `hostname` & Scoped Scratch Helper** | 1. Add `hostname` to `src/platform/process-identity.ts` and migrate `src/records/lease/file.ts` (zero `node:*` left in domain `src/`).<br>2. Create `test/scratch.ts` (`makeScratchDir`, `makeTestDir`).<br>3. Fix all **11 leaking temp-dir sites** (`git-tools/platform-git.test.ts`, `records-store/{records-export,records-find,records-journal,settings-store,records-fixes}.test.ts`) and the 2 hand-wrapped Effect acquisitions (`review-capture-commit.test.ts`, `mailroom-pump-disposition.test.ts`). | Zero `node:*` imports in `src/` outside `src/platform/process-identity.ts`; all 11 leaking temp-dir sites have scoped/guaranteed cleanup; `bun run check` + `--suite compatibility` green. |
| **P0-B: Migrate `node:url` (11) & `node:crypto` (9)** | 1. Replace all 11 `node:url` sites (`changed.ts`, `controls/run.ts`, `controls/harness.test.ts`, `machines-inventory.test.ts`, `package-contract.test.ts`, `records-lease.test.ts`, `review-targets.test.ts`, `surface.ts`, `wire/revision.ts`, `wire/revisions.ts`, `worker-lifecycle.test.ts`).<br>2. Replace all 9 `node:crypto` sites (`seal-diff.ts`, `review-recheck.test.ts`, `seal-capture-paths.test.ts`, `surface.ts`, `mailroom-pump-disposition.test.ts`, `mailroom-schedules.property.ts`, `station-tap-schedules.property.ts`, `server-activation.mjs`, `ci/run.ts`). | Zero `node:url` and zero `node:crypto` imports across `packages/opencode-directorate/{src,test}/`; surface golden bytes unchanged; `bun run check` + `--suite policy` + `--suite compatibility` green. |
| **P0-C: Land `directorate/no-node-builtins` Rule + Ratchet Baseline** | 1. Implement `tools/oxlint/directorate/rules/no-node-builtins.ts` + unit tests + CLI sentinels in `tools/oxlint-sentinels.test.ts` (including stale-entry enforcement).<br>2. Enable in `oxlint.config.ts` on `packages/opencode-directorate/{src,test}/**/*.{ts,tsx,mts,cts,js,mjs,cjs}`.<br>3. Enforce **zero** baseline for `src/**` (1 exact `hostname` allowance) and **zero** `node:url`/`node:crypto` in `test/**`; record exact `(file, module)` ratchet entries for remaining P1/P2 `test/**` imports. | `bun run test:tools` and `bun run check` pass with 0 warnings/0 errors; adding any new `node:*` or bare Node import in `src/` or `test/` fails lint immediately. |

---

### Wave P1 — Process Helpers, Wire Streaming & Effect-Callback Service Enforcement

| Track | Scope & Files | Exit Criteria |
| --- | --- | --- |
| **P1-A: Shared Process Helpers & `node:child_process` / `util` / `module` / `events` Migration** | 1. Split dependency-free `resolveBunCache` bootstrap out of `test/wire/revision.ts` for `tools/ci.ts`.<br>2. Create `test/process.ts` (`runSync`/`probeSync`/`inheritSync` on `Bun.spawnSync` with `env: process.env`; `runAsync` on `Bun.spawn`) and expose Git helpers from `test/git-fixture.ts`.<br>3. Migrate all **18 replaceable `node:child_process`** sites (including the generated guard in `controls/harness.test.ts:394`), `node:util` (`promisify`, `inspect` → `Bun.inspect` verifying `logs.ts` patterns), `node:module` (`native-compiler-lifecycle.test.ts` → anchored `Bun.resolveSync`), and `node:events` (`overlap/stuck-worker.ts` → `child.exited`/`signalCode`).<br>4. Delete migrated entries from `no-node-builtins` ratchet baseline. | Only the exact justified allowances remain for `child_process`, `util`, `module`, and `events`; `bun run check`, `--suite compatibility`, and `bun run controls --only ...` pass. |
| **P1-B: Wire Incremental Line Streaming (`node:readline` + `node:stream`)** | 1. Create `test/wire/lines.ts` using `Effect` `Stream.fromReadableStream` → `Stream.decodeText()` → `Stream.splitLines`.<br>2. Update `test/wire/worker.ts` (`Bun.stdin.stream()`) and `test/wire/revisions.ts` (`child.stdout`, adding `lines.ts` to the historical adapter copy list at `:33–44`).<br>3. Delete `readline` and `stream` baseline entries. | Zero `node:readline` and zero `node:stream` imports in the repo; full `--suite compatibility` (candidate + `v0.2.2` cross-release wire and restart-upgrade tests) passes. |
| **P1-C: Effect-Callback `fs`/`path` Migration & `prefer-effect-platform-service` Widening** | 1. Migrate the **241+ raw `fs`/`path` calls inside Effect callbacks** (and `records-lease.test.ts`'s 23 `cleanup()` sites + `review-support.ts` raw-FS re-exports) to `FileSystem`, `Path`, `test/scratch.ts`, and `MemoryFs` where applicable.<br>2. Extend `tools/oxlint/directorate/rules/prefer-effect-platform-service.ts` to catch `node:fs`, `node:fs/promises`, `node:child_process`, and `Bun.file`/`Bun.write`/`Bun.spawn`/`Bun.spawnSync` inside Effect callbacks, and enable it across `packages/opencode-directorate/test/**` in `oxlint.config.ts`. | `prefer-effect-platform-service` passes across all `src/**` and `test/**` with 0 diagnostics; Effect workflows cannot bypass `FileSystem`/`Path`/`ChildProcessSpawner` via either Node or Bun APIs. |

---

### Wave P2 — Retire Ratchet Baseline, Tighten Effect Assertions & Update Docs

| Track | Scope & Files | Exit Criteria |
| --- | --- | --- |
| **P2-A: Remaining Leaf `fs`/`os`/`path` Migration & Baseline Deletion** | 1. Migrate remaining leaf `mkdtempSync`/`tmpdir()`/`rmSync` fixtures to `test/scratch.ts`, async runner file reads/writes to `Bun.file`/`Bun.write`, and the 2 `globSync` sites (`arbitraries/boundaries.ts:431`, `machines-inventory.test.ts:40`) to `Bun.Glob` (verifying match order).<br>2. Retain only explicit, documented allowances for irreducible sync/OS boundaries (`git-fixture.ts` `verbatimSymlinks`, `cached-git-spawner.ts` `ctimeNs`, `controls/run.ts` copy filters/hard links, `devNull`, `availableParallelism`, sync `path` tooling where Bun has no drop-in).<br>3. Delete the transitional ratchet baseline from `directorate/no-node-builtins`, leaving only the permanent exact allowance table + stale-allowance policy test. | Transitional ratchet table removed; zero stale allowances; `bun run check`, `--suite policy`, `--suite compatibility`, and `bun run test:tools` green. |
| **P2-B: Effect-Native Failure Assertions (`Effect.exit` / `Effect.result` / `Schema.decodeUnknownResult`)** | 1. Audit and convert the ~51 `assert.rejects(run(...))` / `runPromise(...)` Effect-boundary tests (starting with `seal-fixes.test.ts`, `review-render.test.ts`, `review-request.ts`) and schema-decode `assert.throws` tests (`dispatch-event-boundary.test.ts`) to `Effect.exit` / `Effect.result` / `Schema.decodeUnknownResult`, asserting concrete `Fail` vs `Die` vs `Interrupt` causes.<br>2. Preserve host/Promise boundary assertions, `AssertionError` shrinking in `machine-protocol/policy/review.ts`, and all control failure pins (`[assert:<id>]` and legacy substrings). | Affected controls pass **mutated** runs (`bun run controls --only <ids>`) as well as `--applies`; stronger typed failure coverage without losing narrowing or reporter fidelity. |
| **P2-C: Documentation & Final Verification** | 1. Update `packages/opencode-directorate/test/README.md` (selection matrix, `scratch.ts`/`process.ts` recipes, `node:assert/strict` + `Effect.exit` policy), `packages/opencode-directorate/src/AGENTS.md` (`ProcessIdentity` adapter rule), and `AGENTS.md`.<br>2. Run full pre-merge gate: `bun run ci`. | `tools/doc-contract.ts` passes; full `bun run ci` exits `0` with 0 warnings, 0 errors, 0 suggestions, and all mutation controls caught. |

---

## 6. Target Permanent Allowance Table (Post-P2)

Every permanent Node built-in allowance in `packages/opencode-directorate/` must be narrow, member-scoped, and documented with a concrete contract reason:

| File | Module | Allowed Members | Why No Effect/Bun Substitute Exists |
| --- | --- | --- | --- |
| `src/platform/process-identity.ts` | `node:os` | `hostname` | Live host identity adapter (Effect `NodeServices` provides no hostname) |
| `test/**/*.{ts,tsx,mts,cts,js,mjs,cjs}` | `node:assert/strict` | `default` (`assert`) | Harness `AssertionError` protocol for `controls/reporter.ts`, property shrinking, and TypeScript `asserts` narrowing (487 sites) |
| `test/typescript-project.ts` | `node:child_process`, `node:events` | `ChildProcess`, `once` | Third-party TypeScript API private child process; `API.close()` resolves before child exit |
| `test/package-fixtures/tui-resolver.mjs` | `node:module` | `isBuiltin` | Exact built-in module classifier inside `Bun.plugin` resolve hook |
| `test/plugin-core/hook-bounds.test.ts` | `node:async_hooks` | `AsyncLocalStorage` | Correlates concurrent Promise hook invocations to their Effect `DiskEntry` notifier |
| `test/gui-bundle.ts` | `node:vm` | `runInThisContext` | Evaluates CJS GUI bundle with injected host-module `require` allowlist |
| `test/run.ts` _(optional)_ | `node:util` | `parseArgs` | Bun has no native `parseArgs`; retain unless adopting Effect CLI |
| `test/git-fixture.ts`, `test/cached-git-spawner.ts`, `test/controls/run.ts`, `test/harness.ts`, `test/run.ts`, `test/overlap/stuck-worker.ts` | `node:fs`, `node:os`, `node:path` | Exact narrow members only (`cpSync`, `statSync`, `linkSync`, `devNull`, `availableParallelism`, `hostname`, `tmpdir` in `stuck-worker.ts`, sync `path` helpers) | `verbatimSymlinks`, `bigint` `ctimeNs`, copy filters, hard links, portable `devNull`, scheduler parallelism, and sync path manipulation absent from Bun `1.4.5` / Effect `4.1.0` |
