# Read-only periodic review: Phase A tooling (`4899ca7`, uncommitted ledger+exam, `sem/audit-detector@5d641e4`)

## Verified clean (no defect found)

- **Comment-strip leakage (`tools/refactor/exam.ts`):** `blindSource` across all 98 `sem-base` `src/**/*.ts` files left `0` Babel comment tokens, `0` line-count shifts, `0` parse errors, and `0` uncovered `src/*.ts` files (`gui.ts`/`tui.ts`/`rpc.ts`/`index.ts`/`exclusions.ts` all assigned).
- **Existing refactor tests & ad-hoc `tsc`:** `ownership.test.ts`, `ledger.test.ts`, `exam.test.ts` (15/15) and `5d641e4`'s `audit.test.ts` (2/2, `audit.ts --check` in 1.85 s, `oxfmt --check` clean on `mechanical.json`) all pass; ad-hoc `tsc --noEmit` over `tools/refactor/*.ts` + `audit.ts` is currently clean.
- **Flake fix core (`packages/opencode-directorate/test/plugin-review-children.test.ts:574–588`):** Waiting on `settled()` before and after each `TestClock.adjust("30 seconds")` genuinely eliminates the race where virtual time timed out boot/gap real-FS work.

---

## Top 6 prioritized verified issues

### 1. Ownership check blocks parallel lanes AND rejects planned Phase B/C paths + anchor-only test citations

- **Paths:** `tools/refactor/ownership.ts:32–54,353–393`, `tools/refactor/ownership.test.ts:36–40`, `tools/refactor/ownership-rules.ts:19–97`, `tools/refactor/ownership-citations.ts:95–97`, `package.json:15`, `packages/opencode-directorate/test/ci/run.ts:294`
- **Verified evidence:**
  - `ownership.test.ts:36–40` runs `ownership.ts --check` unconditionally on every `bun run check` and `bun run ci`, with no `SEM_LANE=1` bypass. Any lane adding/moving a file or changing an import/citation/control fails unless it mutates orchestrator-owned `refactor/ownership.json` (4,579 lines → guaranteed cross-lane merge conflicts, violating §5.1).
  - Tested in scratch: **14/14** planned Phase B/C paths (`src/platform/reply-channel.ts`, `src/platform/hook.ts`, `src/platform/heard.ts`, `src/platform/pump/machine/machine.ts`, `src/workflow/review/effect/file.ts`, `src/workflow/review/capture.ts`, `src/workflow/review/door.ts`, `src/workflow/ship/outstanding-writes.ts`, `test/arbitraries.ts`, `test/arbitraries.test.ts`, `test/blackbox/host.ts`, `test/machine-routing.ts`, `test/machine-protocol.ts`, `test/layout/platform.json`) throw `expected one owner, found none`.
  - `ownership-citations.ts:95–97` searches all `test/` modules (including `test/controls/**`) for anchor-only `%% Tests:` citations, which will collide on 66/158 chart test titles once §6.5 drops line ranges.
- **Minimal fix:**
  1. Under `SEM_LANE=1`, have `ownership.test.ts` run `buildOwnership(...)` to verify every tracked file has a valid owner and valid citations, but skip the byte-compare against `refactor/ownership.json` (orchestrator regenerates on merge, matching `ARCHITECTURE.md` / `index.html`).
  2. Exclude `test/controls/` when resolving anchor-only `%% Tests:` in `ownership-citations.ts:95–97`.
  3. Broaden `ownership-rules.ts` directory/prefix patterns (or add a phase-B/C rule table) before pre-split so planned directories (`machine/`, `effect/`, `test/blackbox/`, `test/layout/`, lifted services) map cleanly to their owning lane.
- **Proving test:** In `tools/refactor/ownership.test.ts`, assert: (a) `SEM_LANE=1` passes when a new owned file is staged without updating `refactor/ownership.json` and still fails on an unowned path; (b) an anchor-only `%% Tests:` citation succeeds when the same test title also appears in `test/controls/catalog.ts`; (c) every planned Phase B/C path resolves to its intended lane/orchestrator.

### 2. `audit.ts --check` invalidates `refactor/audit/mechanical.json` on the first refactor edit (no baseline pin)

- **Paths:** `sem/audit-detector@5d641e4`: `tools/refactor/audit.ts:1375,1400–1423`, `tools/refactor/audit.test.ts`, `refactor/audit/mechanical.json`
- **Verified evidence:**
  - `audit.ts:1400` scans live `globSync("packages/opencode-directorate/src/**/*.ts")` (including untracked files) and writes `{ files, limits, version: 1 }` with no baseline commit SHA (`1375`). Once Phase B/C edits `src/`, `audit.ts --check` immediately fails unless the 25,492-line `mechanical.json` is rewritten on every commit (and `audit.test.ts` never invokes `--check`, so drift is also silent if unwired).
  - Secondary evidence noise: `audit.ts:1262–1269` flags 12 domain `{ target: ... }` objects outside machine files (`seal/ends.ts`, `records/export.ts`, etc.) as `A3`.
- **Minimal fix:** Decide and encode mode explicitly: record `baseline: "e6e803f..."` in `mechanical.json` and have `--check` verify `mechanical.json` against `sem-base` (or pass `--ref <git-ref>` using a detached worktree/snapshot, keeping `mechanical.json` immutable as Phase A baseline evidence), while leaving live-tree runs for on-demand wave/final sweeps (`audit.ts --live` / `--out`).
- **Proving test:** In `tools/refactor/audit.test.ts`, mutate a tracked source file in a temp git repo after generating a baseline-pinned report and assert `--check` still verifies against the pinned ref, while a tampered `mechanical.json` fails `--check`.

### 3. `ledger.ts --check` hits an ~8–9 s `git show` subprocess cliff the moment the first resolution lands

- **Paths:** `tools/refactor/ledger.ts:33–41,84–90,109–116,204–210`, `tools/refactor/ledger.test.ts:24–29`
- **Verified evidence:**
  - Measured directly: with `0` resolutions, `ledger.ts --check` spawns `98` sequential `git show` processes (`2.18 s`). Once `resolutions.length > 0` (`112–116`), `originalWitnesses()` spawns **228 additional sequential `git show` processes** (98 `src/` files a second time + 129 `test/` files + `ARCHITECTURE.md` = `326` `git show` forks total). Scratch benchmark of the resolution path alone took **`6,904 ms` (`6,048 ms` in `git show`, only `855 ms` in Babel parsing)** — pushing `ledger.test.ts` to ~9 s on every `bun run check` and `bun run ci`.
- **Minimal fix:** Replace per-file `git show` with a single `git cat-file --batch` call fed all `<baseline>:<path>` specs on stdin (reusing the `src/` contents between `baselineRows` and `originalWitnesses`), or store baseline witness hashes in `refactor/ledger/baseline.json` once at `--init`.
- **Proving test:** Add a test in `tools/refactor/ledger.test.ts` exercising `check` with ≥1 resolution against `sem-base` (in a temp resolutions dir or helper) and asserting batch-read parity with `git show` under a tight time budget (<1.5 s).

### 4. Ledger resolution witnesses reject 922 valid code declarations, subdir tests, non-bare durations, and nearby duplicate-comment refactors

- **Paths:** `tools/refactor/ledger-check.ts:122,136,165–199,234–262`, `tools/refactor/ledger-source.ts:260–287,383–387,407–438`
- **Verified evidence (all reproduced in scratch):**
  1. **Cross-file witness collisions (`ledger-check.ts:136,184`):** `keyOf` is `${digest}:${name}` (no `path`) and requires `at.length === 1` globally. **922** live code `(digest, name)` pairs in `src/` already collide (e.g., identical property/helper names across `gui.ts`/`tui.ts`, `Schema` fields) and fail with `found 2` even when `--proof` pinpointed one file+line.
  2. **Subdirectory tests ignored (`ledger-check.ts:122`):** `/^[^/]+\.test\.ts$/` excludes `test/blackbox/*.test.ts`, `test/controls/*.test.ts`, `test/ci/*.test.ts`, and `tools/oxlint/**/*.test.ts` (`witnessesIn` returned `[]`).
  3. **Duration detection too narrow (`ledger-source.ts:383–387`):** Only `const X = Duration.foo(...)` gets `kind: "duration"`; `{ grace: Duration.seconds(30) }` and `Duration.seconds(30).pipe(...)` both emitted `kind: "code"` and fail `--proof duration`.
  4. **Protocol headings with child subheadings (`ledger-source.ts:411–437`):** `## Ask DAG\n### Edges\n...` dropped `Ask DAG` completely (`protocolWitnesses` returned `["Edges"]`), and adding a subheading truncates a parent section's digest.
  5. **Duplicate baseline comments (`ledger-check.ts:234–262`):** `baseline.json` has 7 duplicate comment-text pairs (14 rows). Resolving copy 1 while renaming a symbol in the 20 tokens after untouched copy 2 fails both `unresolved comment missing` and `retained duplicate changed its anchor`.
- **Minimal fix:** Include relative `path` (or allow disambiguated `{ path, name, digest }` when globally non-unique, updating `path` only on explicit moves); change `ledger-check.ts:122` to `/\.test\.ts$/u` (excluding `controls/` only for `control` vs `test` or allowing both); detect `Duration.*` in `node.value` and receiver chains in `ledger-source.ts:383–387`; include subheadings in parent `protocolWitnesses` sections (or document leaf-heading rule); and when resolving 1 of N identical copies, match by `(text, file)` before falling back to 20-token anchor.
- **Proving test:** Add adversarial unit cases in `tools/refactor/ledger.test.ts` covering: (a) identical property/helper in two files disambiguated by path, (b) `test/blackbox/foo.test.ts` as a `property` witness, (c) `Duration.seconds(30)` in an object property and `.pipe(...)`, (d) parent Markdown heading containing a `###` subheading, and (e) resolving 1 of 2 identical comments while renaming a variable next to the retained copy.

### 5. `tools/refactor/*.ts` (and root `tools/`) are omitted from `tsc` typechecking and `bun run test`

- **Paths:** `package.json:13–15`, `tsconfig.base.json`, `packages/opencode-directorate/test/ci/run.ts:289–298`, `packages/opencode-directorate/tsconfig.json:38`
- **Verified evidence:**
  - `ls tools/**/tsconfig*.json` finds none; `bun run typecheck` (`turbo run typecheck`) and `test/ci/run.ts:289` check ONLY `packages/opencode-directorate/tsconfig.json` (`src/**/*.ts`, `test/**/*.ts`, `vite.config.ts`). Type bugs in `tools/refactor/*.ts` (including `audit.ts`, `ledger*.ts`, `ownership*.ts`, `exam.ts`) are never caught by `typecheck`, `check`, or `ci` — Node 24 strips types at runtime.
  - `package.json:14` (`"test": "turbo run test"`) skips `tools/refactor/*.test.ts`, and `package.json:15` runs `node --test 'tools/refactor/*.test.ts'` without `--test-timeout=60000`.
- **Minimal fix:** Add a small `tools/tsconfig.json` extending `../tsconfig.base.json` (`noEmit: true`, `allowImportingTsExtensions: true`, `types: ["node"]`, `include: ["refactor/**/*.ts", "ci*.ts"]`), run `tsc -p tools/tsconfig.json` in root `typecheck` and `test/ci/run.ts`, and add `--test-timeout=60000` to `package.json:15` (and wire `tools/refactor/**/*.test.ts` so nested tests aren't silently missed).
- **Proving test:** Introduce a deliberate type error in a scratch copy of `tools/refactor/exam.ts` and verify `tsc -p tools/tsconfig.json` exits non-zero.

### 6. Unbounded `settled()` wait in flake fix (`4899ca7`) and minor `exam.ts` blind-packet edge gaps

- **Paths:** `packages/opencode-directorate/test/plugin-review-children.test.ts:518,575`, `packages/opencode-directorate/test/harness.ts:377–395`, `tools/refactor/exam.ts:40,59,71`
- **Verified evidence:**
  - `plugin-review-children.test.ts:575` calls `Effect.promise(() => settled())` with **no `adjust` and no `AbortSignal`** inside a test with `{ timeout: 10_000 }` (`518`). `harness.ts:377–395` recurses via `await delay(1)` forever while `!quiet()`; if a refactor leaves an activation busy (or hits a `blockedWaits()`), the 10 s test timeout fires while `settled()` keeps the event loop pinned until the 60 s process timeout kills the worker.
  - `tools/refactor/exam.ts:59` filters only `file.endsWith(".ts")` (silently dropping `.mts`/`.cts`/`.tsx`, unlike `ledger-check.ts:13`), and line `71` unconditionally strips comments even on candidate commits (which masks leftover candidate comments during wave exams unless `--assert-clean` or G1 runs alongside).
- **Minimal fix:** Pass `t.signal` into `settled(adjust, signal)` in `test/harness.ts:377–395` (throwing on `signal?.aborted`) and forward `t.signal` at `plugin-review-children.test.ts:575`; widen `exam.ts:59` to `tsFile` (`/\.(?:[cm]?ts|tsx)$/u`) and add an optional `--strict-clean` mode for post-G1 candidate packets that fails if `commentRanges(...).length > 0`.
- **Proving test:** (a) In `test/harness.test.ts`, pass an already-aborted `AbortSignal` to `settled` while `!quiet()` and assert prompt rejection instead of spinning; (b) in `tools/refactor/exam.test.ts`, assert `--strict-clean` rejects a packet containing a comment and `examPacket` includes `.mts` if present.

---

_Skipped:_ did not run full `bun run ci`, `bun run controls`, or inspect individual lane audit `.md` prose files (`refactor/audit/W*.md`). _Key risk:_ Issue #1 (`ownership.ts --check` + rigid `ownership-rules.ts`) and Issue #2 (`audit.ts --check` against live `src/`) will immediately break lane checks the first time Phase B/C adds, splits, or edits a file under `src/` or `test/`.
