# §4.3 routing admissions

The candidate routing driver is `packages/opencode-directorate/test/machine-routing.ts`; `test/machine-routing.test.ts` collects the per-machine suites. The structural event × configuration matrix from `8eaf9c8` is unchanged. This tier uses the complete `sem/arbitraries@a5f355a` helpers for correlated examples, not arbitrary machine snapshots.

## What the positives establish

- The matrix checks handler presence and independent impossibility rules, including crossed parallel configurations. The live suite instead requires a reachable witness for **each leaf and each declared external event type**; it does not try to visit every parallel configuration or every event × leaf pair. Internal events, timer firings, and invoke completions come from the runtime; the suites don't send them through the public event driver.
- The producer schedules select what may arrive independently of the receiving machine's `can()` or handler table. They use explicit gates and the Effect test clock. Among the generated examples (size 4, one fixed sample per named seed), `routing:binding` ties START to its session and cancel ID, `routing:pump` ties the queued envelope to its cancellation and claim, `routing:review` ties capture to its request and seal ID, and `routing:station` supplies opening token 2513 and three consecutive host items. The first item waits for the opening mark, each next item for the previous item's settlement, and stream end for the last settlement. The retry and lease-loss schedules use fresh opening tokens. Both resubscription and the final host shutdown reach the real Station machine.
- Routed payloads and observed snapshots are checked against their decoded schemas, including root context and declared active-node context and input. The Station also checks its declared mark output. `sendAndAwait` acknowledges traversal, not a command reply: separate checks cover correlated admissions, latches, replies and committed results. A drop is an unchanged snapshot with no actions; an explicit empty handler is not a drop. Rejection counting is a separate assertion and does not stand in for schema validation or handling.
- P7: on the pinned Effect adapter, live inspection reported empty resolved microsteps for the scratch Review `classify` and Ship `abandoning → restore` probes. `xstate/graph` replay showed stable snapshots only. The suite asserts the exact pure `getInitialMicrosteps`/`getMicrosteps` edge on the real machine, paired with a live destination and, for command exits, the correlated reply. For Ship deletion, that is `loading → abandoning → restore` plus live `dropping`/`gone`, the superseded original request and the deletion result.
- Holding alone uses a native filesystem and the actual private placement implementation on isolated roots. A scoped spy delegates to the original `holdingMachine.transition` and records its typed results; it doesn't construct `Placed`, install `.provide` replacements, or alter a transition. It witnesses real grant/heartbeat/release, heartbeat loss, live-holder refusal and failed placement. The other live suites control only the named invoke/action seams, not the machines' targets or guards. Pure Dispatch settlement is covered separately through its exported producer reducers.

| Machine    | Leaves witnessed | External event types |
| ---------- | ---------------: | -------------------: |
| Activation |                5 |                    3 |
| Pump       |               12 |                    5 |
| Station    |               14 |                    2 |
| Holding    |                8 |                    1 |
| Review     |               31 |                   11 |
| Binding    |               12 |                    4 |
| Ship       |               36 |                   12 |
| Observer   |                7 |                    0 |
| **Total**  |          **125** |               **38** |

## Reproduction

Node `24.11.0`, Effect `4.1.0`, `@xstate/effect` `1.0.0-beta.3`, and XState `6.0.0-beta.5`. From the repository root, with dependencies installed:

```sh
candidate=$PWD/packages/opencode-directorate
baseline=$(mktemp -d)
git archive sem-base packages/opencode-directorate/{src,agents,skills} | tar -x -C "$baseline"
pkg=$baseline/packages/opencode-directorate
cp -R "$candidate/test" "$pkg/test"
cp "$candidate/package.json" "$pkg/package.json"
ln -s "$candidate/node_modules" "$pkg/node_modules"
cd "$pkg"
node --test --test-timeout=7000 test/machine-routing.test.ts test/machines-matrix.test.ts
```

`sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`): **19 passed**. In the candidate package, the same command plus `test/arbitraries.test.ts` passed **47 tests**; package `bun run typecheck` and targeted lint/format also passed. The focused routing file passed **20 consecutive runs**. Full CI was not run.

## Matching negative runs

Each run used the same extracted source, tests, and dependencies, and exactly one matched substitution in a scratch Node `registerHooks({ load })` hook. The hook asserted the match was unique before serving the changed module. No candidate production file was edited. Run each row from `$pkg`, with its selector from the table:

```sh
scratch=/private/var/folders/ny/811jktnd2197kbyxhgf562h40000gp/T/opencode/sem-routing.m6YL3Q
ROUTING_MUTANT="$id" node --import "$scratch/routing-mutant.mjs" \
  --test --test-timeout=7000 --test-name-pattern="routing: $selector" \
  test/machine-routing.test.ts
```

The probe script and logs are retained in the task's `sem-routing.m6YL3Q` scratch directory. The single substitutions are specified here so the runs can also be reproduced by applying one edit at a time to a fresh extracted copy and running the same command without `--import`.

| ID | Selector | Single-site mutation | Observed exit 1 |
| --- | --- | --- | --- |
| M1 | Review | `workflow/review/actor.ts`: remove the root `RECONCILE` handler, leaving its event schema | `review silently dropped RECONCILE` during an accepted transaction |
| N4 | Review | Change `open.work.idle`'s `REFRESH` target from `refreshing` to `transacting` | `REFRESH must enter open.work.refreshing, not the generic door` |
| N4b | Review | Change `open.work.idle`'s `REPORT` target from `filing` to `transacting` | `REPORT must enter open.work.filing, not the generic door` |
| N4c | Review | Change `open.work.idle`'s `AUTO_REPORT` target from `filing` to `transacting` | `AUTO_REPORT must enter open.work.filing, not the generic door` |
| CANCEL | Review | Add `target: "#review.open.work.idle"` to root `cancel`'s returned transition | `cancel must not exit an in-flight transaction` |
| STATION | Station | `platform/station.ts`: on `SUBSCRIBED`, keep rather than increment `context.subscriptions` | `the first retry can mark with no window` (456 instead of `undefined`) |
| SCHEMA | Station | In `ItemSchema`, change `Schema.Finite` to `Schema.Finite.check(Schema.isLessThan(0))` | `station SUBSCRIBED`: the actual positive token failed the declared schema independently of runtime rejection |
| P7 | Ship | `workflow/ship/actor.ts`: in `abandoning.always`, return `{ ...restored(context), target: "resting.absent" }` instead of `restored(context)` | `missing microstep: live.progress.abandoning → live.progress.restore`; the live destination and both reply assertions, which run first, still passed |

Failures were assertions, not module-load errors, timeouts or unresolved fixtures. The mutants do not imply exhaustive transition, interleaving or end-to-end host coverage.

## Hardened baseline

The follow-up retains `01b630a` as the original routing witness. The staged pilot is not included.

The hardened routing and matrix run passed **23 tests** on `sem-base`. The earlier eight mutations were rerun; Review selectors now use `Review preserves` and Ship uses `Ship follows` to select the same deterministic tests.

**Deterministic coverage:** 118 leaves require live snapshots; seven named transient leaves require a resolved pure edge paired with an independent live outcome. Intermediate snapshots are validated but cannot satisfy the live-leaf assertion. The associated 38 external event types are unchanged. Holding checks the one real `RELEASE` leaving `holding`, its receipt and vacate result, and no error or rejection. The positive path never generates private `Placed` itself. Station validates finite and `undefined` mark outputs against the real declared schema, and retries both normal stream completion and typed failure only after the last token settles. Binding's real filesystem test holds the actual `commit.json` rename, cancels the tool call, observes that Binding stays in `openOrTake`, then verifies one journal publication, the persisted seal owner, and the marker. Ship separately checks cancellation while the `committed` invoke is held, followed by a single write and FIFO replies.

**Sampled schedules, not added to the leaf count:** size 6, 32 complete live runs for each fixed seed. `routing:review-schedules` produced 29 distinct ordered choices among settings, origin register/take, store-change notification, refresh, and transaction. `routing:ship-schedules` produced 27 distinct external-event words, varying idle observations and correlated enqueue/settlement pairs, then pause, failed execution, queued-input cancellation, deletion, or yield. Request/inbox identifiers are correlated within their own schedule; IDs and timestamps alone do not add to these counts. These samples do not enumerate all timings or interleavings.

The additional negatives used the same extraction and runner, changing the `--import` script to `$scratch/routing-hardening.mjs`. Run each with its `routing: <selector>` test-name prefix and the listed `ROUTING_MUTANT`. The two driver controls mutate only the miniature driver fixture; the rest each edit one production definition in the scratch loader. All exited 1 with the named assertion.

| ID | Selector | Single-site change | Failed assertion |
| --- | --- | --- | --- |
| ACT | activation | Standing-down `RESUME` keeps `resume: false` | `activation must remember a resume requested during drain` |
| PUMP | Pump | A yielding Pump settles a newly arrived envelope as `cancelled`, not `requeue` | `Pump must settle each correlated envelope with its own FIFO outcome` |
| BIND_CANCEL | Binding keeps | Matching root cancel trips the latch **and** targets `.idle` | `Binding cancel must not exit the real openOrTake commit` |
| BIND_CLEAR | Binding admits | `clearing.YIELD` exits early to `released` | `Binding must finish the marker clear before yielding` |
| SHIP_CANCEL | Ship follows | Root `cancel` prematurely targets paused rest | `Ship cancel must not exit committing before the write completes` |
| HOLD | real lease | Remove the `holding.RELEASE` handler | `Holding silently dropped RELEASE` |
| OBS | observer | Replace the remote holder token from locate with `"wrong-holder"` | `observer must follow the resolved remote holder` |
| DISPATCH | pure Dispatch | Claim any nonempty title instead of the matching launch title | `Dispatch must not claim a child with an unmatched launch title` |
| CONTEXT | activation | Initialize `resume` as a string | `activation context` |
| LIVE_INPUT | Ship follows | Require a new token in the active `committing` input without sending it | `ship.live.progress.committing input` |
| STATE_INPUT | Ship follows | Require a new token in transient `refusing` input without sending it | `ship.live.progress.refusing input` |
| REJECT | driver | Inject an external `INTERNAL` before the valid driver sends | `routing-driver rejected events` (`internalEvent`) |
| MISSED_LEAF | driver | Keep the pure edge into `working`, but omit the matching live delivery | `routing-driver: unwitnessed live leaves` (`working`) |
| STATION_DROP | Station | Remove `idle.ITEM` but keep the subscribed stream and schema | `station silently dropped ITEM` before waiting on `handling` |
