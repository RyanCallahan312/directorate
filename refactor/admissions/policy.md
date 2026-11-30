# §4.4 pure policy admission

Baseline `sem-base` = `e6e803f37e77c69426cb72983c4c773f323b34c8`. The collected entry is `packages/opencode-directorate/test/semantic-policy.test.ts`; it imports `test/machine-protocol/policy.ts`. Each property checks 128 recipes with Effect's `Arbitrary.checkEffect` via the existing `check` runner, seed `sem-policy-v1`. The generator varies epoch offsets, elapsed spans, and duplicate-chain lengths. Related inputs share IDs/evidence; enumerated branches and exact clock edges are selected inside each recipe rather than left to chance.

## Reproduce

From the root of the checkout containing the tests, with the frozen dependencies installed:

```sh
repo=$PWD
scratch=$(mktemp -d)
git archive sem-base package.json tsconfig.base.json packages/opencode-directorate \
  | tar -xf - -C "$scratch"
ln -s "$repo/node_modules" "$scratch/node_modules"
pkg=packages/opencode-directorate
ln -s "$repo/$pkg/node_modules" "$scratch/$pkg/node_modules"
mkdir -p "$scratch/$pkg/test/machine-protocol"
cp "$repo/$pkg/test/machine-protocol/policy.ts" "$scratch/$pkg/test/machine-protocol/"
cp "$repo/$pkg/test/semantic-policy.test.ts" "$scratch/$pkg/test/"
cd "$scratch/$pkg"
node --test test/semantic-policy.test.ts
```

In that disposable copy only, apply one edit below and run the same command. Restore each edited file from `sem-base` before applying the next edit. A kill requires exit 1 and a `Property falsified` result with the named assertion. An unrelated throw, parse error, timeout or discarded run is not a kill.

## Named mutants

Paths are relative to `packages/opencode-directorate/src/` at `sem-base`.

Observed with Node 24.11.0 and the package's Effect 4.1.0: **8/8** green on the untouched baseline and again after restoration, **13/13** mutants killed. Twelve mutants failed one property; `DISPATCH-noop-rebuild` failed two properties that each require no revision. All named failures minimized to `{ length: 0, offset: 0, span: 0 }`, replay token `[1,"sem-policy-v1",0,0,[0,0],"PropertyError"]` (with the corresponding property and mutant).

| Mutant | Single edit in the baseline | Required assertion |
| --- | --- | --- |
| CLOCK-floor | `workflow/review/window.ts`: compare `at >= Math.floor(this.drainsAt)` instead of `at >= this.drainsAt` | `P-CLOCK real instant just before drain` |
| CLOCK-lock-exclusive | `workflow/review/window.ts`: use `at > DateTime.toEpochMillis(this.deadline)` in `phaseAt` | `P-CLOCK deadline is inclusive` |
| CLOCK-grace-exclusive | `workflow/review/logic.ts`: use `>` instead of `>=` in `overdueAt` | `P-CLOCK grace exact boundary` |
| DOOR-deny-shiplink | `seal/door.ts`: replace the `ShipLink` arm with `ShipLink: () => quietly(seal)` | `Door ShipLink reported=true` |
| DOOR-owner-first | `seal/door.ts`: put the entire owner-only refusal guard in `called` before the `seal.reportedAt` guard | `Door reported > owner > lockdown precedence (shown)` |
| CUSTODY-double-history | `workflow/review/custody.ts`: remove `new Set(...)` around the previous-owner append in `resumedBy`, retaining both spreads/append | `P-CUSTODY old session archived exactly once` |
| DISPATCH-P3a | `feature/dispatch/settlement.ts`: remove `seen.read.last === seen.again.last &&` from `stands` | `D4 same times are insufficient when last message changes` |
| DISPATCH-noop-rebuild | `feature/dispatch/settlement.ts`: in `settle`, replace the no-change `undefined` with `seal.withDispatches(seal.children)` | `Dispatch missing correlation has no revision`; the follow-up wrong-prompt no-op also fails |
| DISPATCH-undelivered | `feature/dispatch/settlement.ts`: remove `&& delivered(run)` from the follow-up branch of `endsRun` | `D2 execution cannot settle an undelivered follow-up` |
| LEDGER-direct-only | `feature/ledger/decide.ts`: replace `resolvedTarget(decided, d)?.id === entry.id` with `lastOf(d) === entry.id` in `merged` | `L-GRAPH all direct and transitive duplicates reopen` |
| GATES-personnel-first | `feature/report/gates.ts`: swap Coverage and Personnel in `heldBeforeFreshness`, leaving Seats second | `R-GATES Coverage > Seats > Personnel` |
| GATES-dossier-first | `feature/report/gates.ts`: in `heldAfterFreshness`, return `once(seal, phase, dossierGate(ledger))` when defined before testing Drift | `R-GATES Drift before Dossier` |
| SHIP-false-pause | `workflow/ship/step.ts`: construct `Pause.make` instead of `Conclude.make` at the successful conclusion | `Ship decision witness` |

## Contract boundaries

- `drainsAt` can be fractional; `phaseAt` consumes integer UTC milliseconds. An equal-endpoint or one-millisecond window can skip drain. Overdue is independent of public phase. A decoded stored budget is not a request budget.
- Pure Door admission tests the writer/facts contract. `Takeover` reading a reported seal is not permission to mutate it; `ShipLink` can write it, but the stamping transition still refuses to replace an existing ID.
- Dispatch reports an inapplicable transition as no revision, not a value-equal replacement seal. Unaffected children keep identity through real revisions. Custody, Ledger and `Gates.remembering` can produce value-equal _new_ objects; no blanket identity rule is imposed.
- The wire codecs verify valid round-tripped revisions. The separate behavioral assertions are necessary because schema validity alone does not prove the status graph, guard precedence, or correlated evidence.
- `decideShip` already returns the tagged `Proceed | Pause | Conclude` decision. The suite checks all three witnesses with the real schema and an exhaustive match, not every possible Ship observation. This admission does not cover effectful door stages, wake replay, or actual report publication.
