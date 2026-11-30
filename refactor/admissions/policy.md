# §4.4 pure policy admission

Baseline: `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`), Node 24.11.0, package-local Effect 4.1.0. The collected entry `packages/opencode-directorate/test/semantic-policy.test.ts` imports the domain checks in `test/machine-protocol/policy/`.

Only the Window span property is randomized. `sem-policy-v1` executes **128 distinct `(elapsed, budgetMinutes)` recipes**: 110 distinct elapsed spans, 92 distinct stored budgets, and 37 short / 10 middle / 81 long cases. The suite asserts the actual run count. A separate deterministic grid tests 10 exact spans × 5 stored budgets, plus one accepted zero-length window and one rejected reversed window. Clock samples come from the endpoints, not from shifting IDs or timestamps as a proxy for behavior.

The other tests use deterministic cases once. Door executes **880** admissions: **44** phase/filing/owner/catalog-fact rows, each with four non-tool writers and 16 tool/caller combinations. Unowned abandonment is excluded; the same automatic flag is exercised on owned abandonment before lock and on overdue filing at lock. Custody exercises five owner/history combinations and one wake lifecycle with distinct PIDs. Dispatch includes seven reread cases and five promoted-history cases, in addition to its claim, return, and mixed inbox/execution fixtures. Ledger has eight graph lengths × two root outcomes, each with a separate root and duplicate, plus five stored target observations. Gates exercises repeated holds, refresh boundaries and three independent status witnesses; Ship exercises five semantic decision witnesses.

## Reproduce

From the checkout containing the tests, with its frozen install:

```sh
repo=$PWD
scratch=$(mktemp -d)
git archive sem-base package.json tsconfig.base.json packages/opencode-directorate \
  | tar -xf - -C "$scratch"
ln -s "$repo/node_modules" "$scratch/node_modules"
pkg=packages/opencode-directorate
ln -s "$repo/$pkg/node_modules" "$scratch/$pkg/node_modules"
mkdir -p "$scratch/$pkg/test/machine-protocol"
cp -R "$repo/$pkg/test/machine-protocol/policy" "$scratch/$pkg/test/machine-protocol/"
cp "$repo/$pkg/test/semantic-policy.test.ts" "$scratch/$pkg/test/"
cd "$scratch/$pkg"
node --test test/semantic-policy.test.ts
```

Apply one edit in the disposable copy. Run `node --test --test-name-pattern='<selected title>' test/semantic-policy.test.ts`, selecting the named property below, and restore the source before the next edit. A matched kill requires the selected test to exit 1 with an **assertion error beginning with the required assertion**. For no-op cases the real call must return a wrong value; a prior throw, decoder defect, timeout, import failure, or discarded run does not count.

## Named mutants

**Observed:** 19/19 tests passed on the untouched baseline and again after restoring from all mutants. All 50 single-site mutants below matched once and failed the selected test at the named assertion, with no preceding unrelated failure. Paths are relative to the package's `src/`. Property names are title prefixes or distinguishing phrases in the collected tests.

Generated replay check: in `workflow/review/window.ts`, add `+ (this.budgetMinutes > 30 ? 1 : 0)` to the deadline threshold in `phaseAt` and select `P-CLOCK: generated elapsed`. The assertion `P-CLOCK deadline is inclusive` minimized to `{ budgetMinutes: 31, elapsed: 0 }`. Replacing the generated check options with `{ replay: '[1,"sem-policy-v1",1,0,[1,0,0,4,1],"PropertyError"]' }` reproduced that input and assertion. A plain `Error` thrown from `phaseAt` remained a defect and emitted no replay token.

| Mutant | Single baseline edit | Test title / property | Required assertion |
| --- | --- | --- | --- |
| CLOCK-floor | `workflow/review/window.ts`: compare against `Math.floor(this.drainsAt)` in `phaseAt` | P-CLOCK: exact drain | `P-CLOCK real instant just before drain` |
| CLOCK-exclusive | Same file: `>` rather than `>=` at deadline | P-CLOCK: exact drain | `P-CLOCK deadline is inclusive` |
| CLOCK-grace-exclusive | `workflow/review/logic.ts`: `>` rather than `>=` in `overdueAt` | P-CLOCK: exact drain | `P-CLOCK grace exact boundary` |
| CLOCK-budget | `window.ts`: substitute `this.budgetMinutes * 60_000` for endpoint subtraction in `drainsAt` | P-CLOCK: exact drain | `P-CLOCK threshold uses endpoints` |
| CLOCK-allow-reversed | `window.ts`: replace `windowCheck`'s predicate result with `true` | P-CLOCK: reversed window | `P-CLOCK decoder rejects a reversed window` |
| DOOR-deny-shiplink | `seal/door.ts`: `ShipLink: () => quietly(seal)` | W1e-P1: Door | `Door ShipLink reported=true` |
| DOOR-owner-first | Same file: check owner before the reported guard | W1e-P1: Door | `Door reported > owner > lockdown precedence (shown)` |
| DOOR-owner-absent | Same file: add `seal.ownerSession &&` to owner-only refusal | W1e-P1: Door | `Door reported > owner > lockdown precedence (shown)` |
| DOOR-auto-present | Same file: use `autoReported !== undefined` | W1e-P1: Door | `Door reported/refused preserves autoReported and error payload` |
| DOOR-auto-only-locked | Same file: add `&& isLocked(facts.phase)` to the auto-report error flag | W1e-P1: Door | `Door reported/refused preserves autoReported and error payload` |
| CUSTODY-double-history | `workflow/review/custody.ts`: append the old session without deduplication | P-CUSTODY: first takeover | `P-CUSTODY old session archived exactly once` |
| CUSTODY-skip-first | Same file: return before the append if `previousOwnerSessions` is absent | P-CUSTODY: first takeover | `P-CUSTODY old session archived exactly once` |
| CUSTODY-overwrite-gates | Same file: before `resumedBy` applies Custody, clear remembered coverage with `gates.remembering({ coverage: [] })` | P-CUSTODY: first takeover | `P-CUSTODY only the resume fields change` |
| CUSTODY-wake-old-pid | Same file: `woken` keeps `seal.pid` instead of using its argument | P-CUSTODY: wake intent | `P-CUSTODY acknowledgement stores PID and admittedAt` |
| CUSTODY-wake-no-time | Same file: `Recovery.admittedAs` sets `admitted` but not `admittedAt` | P-CUSTODY: wake intent | `P-CUSTODY acknowledgement stores PID and admittedAt` |
| DISPATCH-noop-rebuild | `feature/dispatch/settlement.ts`: `settle` returns `seal.withDispatches(seal.children)` on no change | D1: launch and claim | `D1 missing correlation has no revision` |
| DISPATCH-d3-withdraw-running | Same file: in the running return handler send a matching errored return to `#dispatch.withdrawn` | D3: errored return | `D3 errored running return keeps the child` |
| DISPATCH-d3-record-rewrites | Same file: remove `!isRecordEnd(event.marker)` in `completed.on.end` | D3: records cannot rewrite | `D3 record failure cannot rewrite completion` |
| DISPATCH-d3-resume-failed | Same file: copy the completed `resume` event handler to failed state | D3: records cannot rewrite | `D3 failed run does not resume` |
| DISPATCH-P3a | Same file: omit last-ID equality from `stands` | D4: recovery requires | `D4 same times are insufficient` |
| DISPATCH-d4-no-reread | Same file: also accept in `stands` when orphaned and `again === undefined` | D4: recovery requires | `D4 missing reread has no revision` |
| DISPATCH-d4-ignore-busy | Same file: omit the busy equality from `stands` | D4: recovery requires | `D4 changed busy has no revision` |
| DISPATCH-d4-ignore-idle | Same file: replace the idle equality in `stands` with `true` | D4: recovery requires | `D4 changed idle has no revision` |
| DISPATCH-d4-no-orphan | Same file: require `seen.read.ended` and ignore `seen.orphaned` | D4: recovery requires | `D4 matching orphan without terminal settles` |
| DISPATCH-d4-last-turn | Same file: take the last terminal message after promoted input, not the first | D4: promoted follow-up | `D4 exact inbox uses its first later turn` |
| DISPATCH-d4-backdate | Same file: omit start-time check on the exact-prompt branch of `promotedInput` | D4: promoted follow-up | `D4 promoted text before start has no revision` |
| DISPATCH-d4-fallback-text | Same file: permit matching prompt as well as ID in the known-inbox branch | D4: promoted follow-up | `D4 queued follow-up cannot fall back to text` |
| DISPATCH-d2-undelivered | Same file: omit the delivered guard in `endsRun` | D2: execution settles | `D2 execution leaves queued, foreign and later runs untouched` |
| DISPATCH-d2-future | Same file: replace `start <= end` in `endsRun` with `true` | D2: execution settles | `D2 execution leaves queued, foreign and later runs untouched` |
| DISPATCH-d2-foreign-end | Same file: remove session equality from `endsRun` | D2: execution settles | `D2 execution leaves queued, foreign and later runs untouched` |
| DISPATCH-d2-start-exclusive | Same file: require `start < end` in `endsRun` | D2: execution settles | `D2 an ordinary run is eligible at its exact start` |
| DISPATCH-d2-not-running | Same file: `deliver` leaves status `launching` | D2: exact prompt | `D2 exact delivery marks the run running` |
| DISPATCH-d2-foreign-delivery | Same file: omit session check from `deliver` | D2: exact prompt | `D2 wrong session has no revision` |
| LEDGER-direct-only | `feature/ledger/decide.ts`: compare `lastOf(d)` instead of resolved target in `merged` | L-GRAPH: refute or resolve | `L-GRAPH all direct and transitive duplicates reopen` |
| LEDGER-reopen-unrelated | Same file: use `d.isDuplicate` alone in `merged` | L-GRAPH: refute or resolve | `L-GRAPH independent root and duplicate keep their values` |
| LEDGER-forget-history | Same file: `reopen` replaces history with current verdicts rather than appending | L-GRAPH: refute or resolve | `L-GRAPH archives old history` |
| LEDGER-original-severity | Same file: `reopen` uses `e.severity` rather than `currentSeverity(e)` | L-GRAPH: refute or resolve | `L-GRAPH keeps the latest confirmation` |
| LEDGER-resolved-clears | Same file: let resolved or confirmed targets clear duplicates in `unresolved` | L-GRAPH: confirmed, resolved | `L-GRAPH only a confirmed target clears a duplicate` |
| LEDGER-cycle-is-target | Same file: return `e` when `seen` already contains its ID | L-GRAPH: confirmed, resolved | `L-GRAPH resolves target of F6` |
| GATES-personnel-first | `feature/report/gates.ts`: swap Coverage and Personnel in `heldBeforeFreshness` | R-GATES: ordered holds | `R-GATES Coverage > Seats > Personnel` |
| GATES-dossier-first | Same file: return an eligible Dossier hold before testing Drift | R-GATES: Drift precedes | `R-GATES Drift before Dossier` |
| GATES-dossier-needs-fingerprint | Same file: require `current` before final Dossier check | R-GATES: ordered holds | `R-GATES unknown freshness still reaches dossier` |
| GATES-loses-dossier-memory | Same file: ignore prior IDs when `key === "open"` in `pushesBack` | R-GATES: ordered holds | `R-GATES remembered dossier must not hold again` |
| GATES-second-refresh | Same file: change `seal.refreshes < 1` to `<= 1` | R-GATES: Drift precedes | `R-GATES first refresh exhausts drift hold` |
| GATES-refresh-clears-freshness | `feature/report/directive.ts`: `driftCleared` additionally sets `freshnessUnverified: undefined` | R-GATES: Drift precedes | `R-GATES refresh clears gate memory and stale files only` |
| GATES-lock-makes-partial | Same file: mark the lock reason as partial in `assess` | R-STATUS: completeness | `R-STATUS lock alone is not partial` |
| GATES-partial-beats-stale | Same file: `directiveStatus` tests `fresh.stale && !partial` | R-STATUS: completeness | `R-STATUS stale wins over partial` |
| GATES-drop-partial-reason | Same file: change `leads unverified` to `entries unverified` | R-STATUS: completeness | `R-STATUS partial reasons are ordered` |
| SHIP-false-pause | `workflow/ship/step.ts`: construct `Pause` instead of `Conclude` for a complete review | Ship: named decision witnesses | `Ship decision witness includes the semantic step` |
| SHIP-wrong-step | Same file: return `FinishStep` rather than `ResumeStep` for an unreported review | Ship: named decision witnesses | `Ship decision witness includes the semantic step` |

## Contract boundaries

- `drainsAt` can be fractional; `phaseAt` consumes integer UTC milliseconds. An equal-endpoint or one-millisecond window can skip drain. Overdue is independent of public phase. The test-only `isOverdue` adapter calls the actual baseline `overdueAt`, isolating the future typed-clock migration.
- Door `Takeover` reads reported seals but does not get a write admission; `ShipLink` does. Its stamping transition still must not replace an existing ID, which is not asserted by this pure Door suite. Early automatic filing is covered via abandonment with an owner; `false` on reported seals is a stored compatibility case.
- No revision is an explicit result where Dispatch promises it. Custody, Ledger, Dispatch children and Gates otherwise compare values, not instance reuse. Recovery checks the stored admission timestamp together with the message, owner and acknowledgement PID, not the internal fallback from its getter.
- Schema and codec closure do not imply behavioral closure. Dossier fixtures construct reachable chains tail-first and use stored-compatible missing/cyclic graphs separately.
- Ship matches the real tagged Decision and Step schemas on five correlated witnesses. The tests do not prove totality over every observation or test machine routing. Effectful door stages, wake replay, and publication remain outside this admission.
