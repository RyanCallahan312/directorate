# Mechanical findings reconciled against the source audit

Source revision `sem-base`. These are manual dispositions of detector candidates, not exemptions from the final guards. The findings below supersede the initial estimates where they disagree. W3-b owns tests, which are outside the source detector.

## W1-a

**W1-a reconciled.** `M` = `src/platform/mailroom.ts`; `K` = `src/platform/keyed-lock.ts`.

**Covered:** A5 found all eight `Map`/`Set` allocations; ownership rows supply the missing lifetimes and release rules. A2 found both context roots, not their field readers. A9 found Kind/Fresh/Offer/Attempt. A6 correctly flags the Mailroom monolith, factory closures, inline machines, and Mailroom service surface; A10 correctly finds duplicated yielding/stopping handlers.

**False positives / triage:** L4 flags an 11-operation PumpDesk and one-operation ActivationDesk. Private A7 names and exempt `make` are not G8 violations. A4 diagnostic prose (`M:95–164`) and generic lock keys are not branding requirements. A8’s identical empty event schemas and flush payloads do not establish shared ownership; A10’s identical `busy` tags alone do not justify merging states. A12 includes routine absence/identity guards, not misplaced policy. A13’s inspection probes, local settlement binding, and close join are not cross-family edges. A11’s process installation and permit bookkeeping must not be removed as mechanical cleanup.

**Misses / additions:**

| Span | Proposed shape | Risk / verification |
| --- | --- | --- |
| `M:90–149,1969–2003` | Typed hook/ask instants; separate remaining caller budget from Pump settling. | Observable; nested deadline mutant, A5. |
| `M:372–400,1452–1483,1886–1917` | Tagged settlement/resubmission; independent retry counters; never replay admitted work. | Observable; P5 plus shared-budget mutant. |
| `M:439–447,799–827,907–997,1103–1107,1201–1214` | Fixed serving ID and yield policy as state inputs; mutable serving progress and pending resume stay state-owned without restarting invokes. | Observable; cancellation and gated-drain permutations. |
| `M:1394–1416,1779–1792,2141–2146`; `src/feature/dispatch/events.ts:169–206` | Selector-only liveness/quiescence; follow the wrapper’s actual completion wait. | Internal; G3/G5 admission fixtures, including joined marker clear. |
| `M:1732–1744,1964–1974,2052–2062,2097–2127,2152–2167` | Preserve pending characterization: stop latch vs release, reused Effect/Stream ID, callback entered vs completed. | Potentially observable; defecting finalizer, concurrent reuse, over-cap callback tests. |

No edits, delegation, or test runs. Ledger classifications excluded.

## W1-b

## W1-b mechanical reconciliation

`C` = `platform/claims.ts`; `S` = `platform/station.ts`.

**New actionable deltas**

- **W1-b-09 · A6 · C:488–493:** Correct W1-b-07: Claims exposes **25**, not 23, service members. Check each replacement capability against L4; preserve the cross-lane migration seam. Internal risk; verify resolved service counts and existing Claims tests.
- **W1-b-10 · A4 · C:267,290:** Type launch-hint keys with the existing `CallId` at the Review/Claims boundary if callers already carry host call IDs. Keep the native map string-keyed; don’t tighten accepted values. Internal risk; verify typing, destructive take, and V2 eviction.
- **W1-b-11 · A8 · S:420 / `index.ts:65`:** Share the session-ID fragment in `host-record.ts` with W1-c if both consumers move. Keep the deletion discriminator local. Internal risk; verify decoder equivalence and deletion ordering.

**False positives / intentional matches**

- **A3:** No finding. `S:1093–1103,1182–1210` are machine routes; `S:593–654` returns a domain verdict, not an XState target.
- **A5 C:383,453:** Fresh read-result snapshots, not long-lived tables. **A6 S:189,798,1363:** Below L4; `1275/1276` count one factory twice.
- **A10 S:1107,1134,1147,1170,1178,1213:** Real duplicate tags, not safe to hoist: idle/standby would become busy. Preserve quiescence.
- **A11 S:558:** Replay progress cursor, not a lifecycle mode. **A13 C:160/S:766:** Local cleanup callback/local pull join, not cross-family waits.
- **A4:** Plain display text, raw host-ingress fields and opaque handover text are intentional (`S:81–128,434–438`; `C:40,46,272`). **A8:** Empty payloads, isolated liveness predicates and structurally equal layout checks don’t imply shared ownership. **A7 S:1358:** `make` is exempt.

**Remaining hits → existing IDs**

A2 and Station time/identity A4 → **03/06**; Claims identity A4 → **07**. A5 and globalThis A11 → **02/06/07**; remaining counters → **02/03**. A6 splits → **01/02/05/07**. A7 names → **01/02/04/05/06/07**. A12 branches → **01/04/05/08**. Gap/deposition waits → **08**. No edits or new checks run.

## W1-c

## New actionable deltas

- **W1C-04 / A6 — Worktree factory is 153 nonblank lines** (`worktree.ts:122–307`), despite the module and six-operation service passing their limits. Extract cohesive path observation, entry decoding and signature/fingerprint functions; leave the factory to bind dependencies. **Observable risk:** alter `NotFound`, Windows index-mode or withheld-byte handling. **Proof:** P05 baseline/mutants, including the Windows double.
- **W1C-07 / A6 — Host exposes 26 upstream domains** (`host.ts:5–7`). This is a real L4 count, not 26 locally authored operations. Seek a line-specific exception for the injected `Plugin.Context`; don’t split the SDK object solely to meet the cap. **Internal risk:** narrowing could break consumers or test doubles. **Proof:** verify it is the original injected context, inventory consumers, retain surface and permission checks.
- **W1C-05 / A6 — Count both nested adapter spans** (`tool.ts:138–263`: 117 and 116 nonblank lines). One split addresses both: move tool installation/invocation and hook/command adaptation into named units. **Observable risk:** altering closure capture, gate order or editor freshness. **Proof:** P06–P07 and the surface fixture.

## False positives / no change

- Git’s five A5 collections are call-local or returned data, not G6 tables. Its parser offsets, Worktree’s parent loop and the runner’s byte accumulator are not A11 scheduling/control debt.
- `host-record.ts:119` passes a local message filter to `flatMap`; not an A13 wait/write. Local `make` collisions are exempt; non-over-limit service rows are inventory.
- A8’s string records (environment vs signatures), `user` literals (stop reason vs message type), and `subagent` literals (tool vs Ship notice) are different contracts. Plain text/argv and host/Git/FS wire tokens need no blanket branding or union replacement.

**Remainder:** Git A6/A9/A12 → W1C-02/03; Worktree variants/policy → 04; catalog rules → 05; activity/names → 06; PID → 08; `invalid` → 09. Retain manual findings the scan missed: typed host times, lossless epoch/storage, actual adapter/cause behavior, and BOM/ID/hash contracts.

No edits, delegation or mutant runs.

## W1-d

**New actionable deltas**

- **A7 — `Granted` is a real G8 collision.** Both `records.ts:8` and `platform/platform.ts:23` export it. Coordinate an expand/contract rename to `LeaseGranted` across records, `index.ts:46,122,130`, and lease tests. Keep the `"Granted"` schema tag and `lease@1` ABI unchanged. **Risk:** internal callers and outcome routing. **Verify:** resolved-export gate, Station grant/standby tests, bidirectional reload.
- **A10 — shared release transition.** `lease.ts:231,236` route `RELEASE` identically from `beating` and `holding`. Consider one parent for those two only; keep `placing` and `releasing` handlers separate. **Risk:** observable if nesting changes heartbeat re-arm, beat interruption, or selector matching. **Verify:** L3 state witnesses, `Q8`, release during an in-flight beat, chart 35.
- **A12 — capture path replacement needs its own characterization.** The W1d-05 split moves `repository.ts:627–659`, which replaces non-directory ancestors and a directory at the destination. **Risk:** observable snapshot loss or write failure. **Verify:** generation-local fixtures for both file→directory and directory→file changes; ensure prior generations stay intact.

**False positives / no action:** `export.ts:98` is listing metadata, not an XState target; `:76,202` are call-local sets; `:83,90` and retry `attempts - 1` are bounded lookahead/indexing and retry arithmetic. `repository.ts:324,435` call a local sequencing helper, not an actor wait. `make` is exempt, `isRunning` is private, and `sameVersion` has no second boundary export. Empty event/action schemas and generic string wrappers are coincidental duplicates; don’t merge distinct wire contracts. Under-limit L4 entries are inventory.

**Remainder:** Lease A2/A4/A6/A11/A12 → W1d-01–03; keep synchronous refcount and `Reflect.set`. Repository journal/version/size → W1d-04–05 (27 members). Export A4/A6 → W1d-07 (`copyReview` 65, `exportReview` 90 nonblank lines). Retention A4 → W1d-08. Ordinary text/path hits do not require branding.

No edits or delegation. Ledger excluded; verifiers were not run.

## W1-e

**Covered.** The detector matches the manual inventory: 16 files, 4,762 lines, 276 comment blocks / 463 comment lines, and all five L1 violations. A6 confirms the main capture, diff, view, and Sessions splits, including Sessions’ L4 violation. A7 catches `settled`/`shown`; A9 locates the admission predicates. A13 finds all five local `withContainment` calls and both seal-tool `mutate` calls; those are legitimate sites, not violations.

**False positives / triage.** All eight A3 hits (`seal/ends.ts:40,72,128,162,179,212,248`; `seal/record.ts:43`) are repository review targets, not machine routing. All 17 A5 hits are per invocation or Effect evaluation, including `boundSeals`’ fresh projection (`seal/sessions.ts:407`). The two omitted `Map.groupBy` allocations (`seal/coverage.ts:156,159`) are local too. A11’s 62 arithmetic hits are not 62 control-flow defects: retain coordinate and page-budget arithmetic unless naming clarifies units. A8’s repeated schema syntax does not establish shared semantics.

**Missing actionable findings.** Paths below are relative to `src/`.

| Evidence / scope | Risk and verification |
| --- | --- |
| `seal/door.ts:219–274`, `seal/sessions.ts:287–375`: reported-first precedence, skip vs. read, checkpoint vs. final save. A13 misses delegated waits and held inline commits. | **Observable:** exhaustive writer/stage matrix; checkpoints under read; queued deadline crossing; post waiter timeout; detached marker clear vs. joined wait. |
| `seal/record.ts:65–80,158`, `seal/diff.ts:41–117`, `seal/repo-path.ts:9–111`: codec boundaries and nonlocal field owners. | **Observable:** bidirectional bytes, window-check rejection, raw section-count mutation, ingress-vs-stored path fixtures, resolved G4 allow/deny calls. |
| `seal/ends.ts:368–377`: inferred `timeoutMs` missed by A4. | **Observable:** use `Duration` internally; TestClock around expiry and exact failure text. |
| `seal/capture.ts:583–637`, `seal/coverage.ts:151–190`, `seal/views.ts:425–435`: drift ordering, duplicate receipt carry, LF-before-NUL grep parsing. | **Observable:** mutate closing fingerprint and carry multiplicity; characterize grep filename framing separately, with no behavior change in this lane. |

No edits or delegation; verification not run.

## W1-f

**Covered.** The detector confirms the four out-of-machine targets (`settlement.ts:189–198`), inline settlement config, oversized `events.ts`, `launch.ts`, and `settlement.ts`, and handler spans already covered by W1F-01/03/04/06/07. The `EndMarker`, Dispatch status, and child status predicate clusters support the evidence/protocol split, not a stored enum rewrite. `withDispatches` calls at `settlement.ts:466,474` are both correctly owned.

**False positives / intentional.** All seven A5 matches in `events.ts`, `lifecycle.ts`, and `wait.ts` are call-local collections or returned projections, not long-lived tables. `settlement.ts:248` is the required root `run`, read across states and after transition. A11’s `input + 1` excludes the promoted message from its terminal search; `indexOf("/") + 1` strips the provider. Neither is a counter. A8’s repeated optional schemas represent independent fields; deduplication would hide meaning. Most A4 strings are prose or raw host ingress; especially keep stored `Actor.agent` open. The two model grammars intentionally differ.

**New concrete follow-ups.**

- **G5 detector gap** — `launch.ts:233–273` destructures `settled` as `write` and awaits it through `answered`, including the taken-first retry branch. `events.ts:169–206` likewise awaits `writing`. The detector lists the post sites and two direct `.settled` reads, but not these aliased waits. **Shape:** add alias-flow admission fixtures for destructuring and helper forwarding. **Risk:** internal enforcement gap. **Verify:** accept both declared Review edges; reject the same alias pattern across an undeclared edge; accept a discarded post handle.
- **Role versus model seat** — `agents/agent.ts:93–104` and `dispatch/seat.ts:40–46` export `Seat` for an agent role and a model/variant value. **Shape:** distinguish `SeatAgent` from `PanelSeat` at the exports, preserving the role ID, schema identifier and encoded fields. **Risk:** internal caller migration. **Verify:** typecheck all consumers and compare settings/RPC and stored fixtures byte-for-byte.

No files changed or checks run.

## W1-g

**Covered.** A6 wizard (`configure-flow.ts:1:1–876:1`) → S3; store factory (`store.ts:63:25–251:2`) and A12 branches → S1/S2; ledger registration and its three nested verdict spans → L1/L3. A9 ledger predicates → L1/L2; seat commands → S3. A13’s three ledger waits, four report-owned `withProtocol` writes, and `autoReport` wrapper → L3/R1/R2. These are legal edges, not ownership violations. The scan misses the manual `sessions.report` wait (`filing.ts:371–381`), replay-ID semantics, normalization exceptions, and stale-revoke shortcut; retain the semantic rows.

**False positives.** All A5 collections are call-local, including render tables used by synchronous callbacks. A11 flags ordinal/index arithmetic, not mutable counters. `SettingsStore` has three operations, so no L4 violation. A8 matches generic schema shapes, not shared domain rules. Settings-scope and note-kind predicates don’t need tagged unions merely because there are several. A4 prose, paths (`at` included), and raw ingress IDs aren’t hidden units; keep wire encodings. Private `opt`/`list`/`load`/`shown`, exempt `make`, and singleton `Entry`/`Verdict` hits aren’t G8 violations.

**New actionable rows** (`src/feature/` paths):

| Exact span | Shape · risk · verification |
| --- | --- |
| `settings/configure.ts:140:30–247:2`, `146:5–223:6` | Separate show/write handlers from registration. **Observable:** preserve role refusal, model lookup cap and exact output; `plugin-settings` + surface golden. |
| `report/filing.ts:1:1–407:1` | Extract notice/epilogue from filing. **Observable:** L2 control and raw-ID reload mutant. |
| `report/render.ts:1:1–510:1`, `158:28–229:2`, `428:29–509:2` | Extract outside-containment rendering; name report assembly steps. **Observable:** compare Markdown byte-for-byte, including section order. |
| `settings/file.ts:176:14–176:22`; `report/directive.ts:65:14–65:24`; `ledger/entry.ts:45:14–45:24` | `describeSettings`, `isDirectiveComplete`, `EntryKindSchema`; avoid generic names even where the counterpart is private. **Internal:** typecheck consumers and run G8 fixtures. |

No edits, delegation, or checks run.

## W2-a

Reconciled `W2-a.json` against `sem-base`. Keep the inventory; revise these interpretations. Paths are relative to `src/workflow/review/`.

- **A2 — confirmed 15 root fields; reader list is incomplete.** `actor.ts:302–310,724–755` reads `seal` through `ofHeld` destructuring; `810–825` compares against the prior clock anchor indirectly through `phaseState(held)`. Keep the held seal/version and typed clock anchor shared across regions; preserve version-only adoption. Move `filing`, `refresh`, `serving`, and frozen `line` to state input; keep mutable `asking` accessible to closing. `cancelled:395` is self-maintenance only; remove the array, not the latch action. `loadedAt:688–694` is the watch’s fixed sample, not the live Bureau arming value (`logic.ts:428–433,470–483`). **Observable** · N4/N4b/N4c; mutants re-enter `open` on adoption or collapse the two load samples under late arming.
- **A3 — three false positives, one semantic miss.** `lifecycle.ts:101,158,421` names the review subject, not machine destinations. No literal G2 violation. `actor.ts:201–214 → 714–717` returns strings used directly as destinations. Return a clock classification and map it inside the machine. **Observable** · kill a mutant routing grace expiry to `locked` instead of overdue.
- **A6 — confirmed.** L1: actor **1,063**, lifecycle **554**. L2: `refreshSeal:214–296` **73**, `rechecking:363–534` **152**, nested attempt `381–528` **130** nonblank lines; latter two overlap. No actor L2 breach (max **40**). L3: `actor.ts:347–1063`; split `open:585–1050` by region, not into one oversized file. Extract lifecycle decisions from the nested attempt, not arbitrary line chunks. **Observable** · conformance plus mutant recalculating ID/window on retry.
- **Other triage.** All eight A5 candidates are call/attempt-local, including `movedUnder`’s immediately consumed closure. `lifecycle.ts:495` is one-based ID allocation, not a mutable counter. A13 `input.capture` is data; lifecycle `capture`/`settled` are capture/retry, not actor waits. `shipStamp:547–553` is the genuine Ship → Review wait; I4 checks stamp ownership.

No edits or delegation; checks proposed, not run.

## W2-b

**Covered.** A2/A3/A9 → W2b-03: remote-only `holder`, five external targets, location predicates. A5/A11 → W2b-01/02: four activation tables, latch lifecycle, request counter. A6 → W2b-01/02/03/06/07: Bureau, observer, wake, prefix decomposition. Correction: `ReviewBureau` exposes **14** members, not 13. A4/A7/A8 overlap typed time, naming and observer input; A12/A13 locate branches and call sites, not ownership or wait semantics.

**False positives / counting.** `bureau:1446,1466,1854–1857`: call-local sets, not long-lived tables. `ObserverDesk` and `ReviewDesk` have six members each, not L4 violations. Nested wrapper/generator L2 hits are real spans, not separate extraction jobs. A4 prose `reason`, `line`, `md` is intentional; A7 `make` is exempt. A8 empty structs and matching optional leaf schemas do not establish shared ownership. A13 `bureau:742` is a startup id; `886,916` complete/expose a handle, not waits. Wiring references are not edges by themselves.

**Semantic deltas the JSON misses** (paths relative to `src/workflow/review`; controls named or proposed):

| Exact span | Proposal · risk · control |
| --- | --- |
| `bureau:673–750,1702–1748` | Compose one Office and publish live Sessions before hydration can wait · duplicate writer/bootstrap hang · omit readiness completion. |
| `bureau:755–784,1120–1128,1390–1508,1682–1689` | Review-owned selectors; preserve running vs served visibility · stale views or missed receipts · stopped-actor fixture; F1/Q4c. |
| `bureau:1180–1216,1309–1325` | Type boundary spans; characterize missed bulletin and claim check/use race before changing routing · stalled waiter or handover · barrier at locate/subscribe and check/adopt; D8. |
| `bureau:874–917,1073–1085,1620–1644,1717–1726` | Classify completion-handle waits, same-id inline commits, detached tells · lost recovery/deadlock · settle before callback, requeue inline wake, join marker clear; Q6b/F4. |
| `logic:479–563` | Extract wake decisions; characterize checkpoint-only disk/live view · duplicate wake or stale recovery · P2b/L4; hold admission past timeout and compare disk with peek. |
| `prefix:81–92,108–132` | Name served-empty versus unserved and unconfirmed versus absent · prefix drift/fail-open · collapse `Some(undefined)` into `None`; Q4b. |

No edits, delegation, or controls run.

## W2-c

### Covered mapping

- **A1:** 80 comment blocks (74 Binding, 2 interrupted, 4 ship-link). F02–F09 capture their semantic destinations; counts are not a resolved comment ledger.
- **A2/A6:** F01/F03–F05 cover root-field lifetimes, selectors, and decomposition. `binding.ts` is 1,667 lines; `opening`, `recover`, and `bindings` exceed L2. **A5/A11** both identify the same activation-local latch table (`:387`), covered by F05/P05–P06.
- **A4/A9/A12:** F02–F04/F07 cover stored strings, kind/link variants, and recovery/start decisions. Preserve the v1 accepted shapes. **A13:** F06/F09 and Ownership classify resolved waits, notifications, and the sole `withShip` call. `interrupted.ts` has no structural hit; F08/P10 still require cutoff coverage.

### False positives / triage

- **A3** `binding.ts:149–163,742–746`: repository targets, not state targets.
- **A4** `:371,466`: error/reply prose is correctly string-typed. `:298,304` are legitimate wire strings; improve the decoded representation, not acceptance.
- **A6:** `BindingDesk` has eight operations, not an L4 violation; nested `effect`/`recover` entries are one decomposition task.
- **A8:** repeated `optional`, empty structs, and version literals don’t establish shared ownership. **A13:** `settled` is a pure context reset, not a capability; `yield*` alone does not establish a wait.

### New actionable deltas

| Span | Proposal | Risk / witness |
| --- | --- | --- |
| `binding.ts:1463–1493` | Share START admission and clear readiness, retaining distinct conflict semantics. Don’t group the three busy siblings merely because their tags match. | Observable; P01/P03/P07: conflict permits START, retains intent on entry, and still handles queued clears. |
| `binding.ts:854–855,1224–1225` | Name marker-call timeout and idle release as distinct `Duration`s; don’t merge marker timeout with Mailroom flush. | Observable; TestClock witnesses at both boundaries. |
| `binding.ts:1245–1252` | Rename `settled` to `resetBindingChange`; make preserved admission receipt explicit. | Internal; P01 checks receipt survives while serving clears. |

No edits, delegation, or test execution.

## W2-d

**Confirmed: 16 `busy` leaves, not 15.** Detector A10 matches `actor.ts:1485–2157`: 12 call `giveWay`; four do not (`committing`, `dropping`, `linking`, `submitting`). Render-only activity is not busy. `attaching`, `attributing`, and `proving` can start guarded writes despite being preemptible; preserve those writes when deletion interrupts the wait. Prove with held-read and held-write cases (`test/ship-inbox.test.ts:179,199`) plus a proposed held-attach-intent case.

**Targets:** All 21 A3 hits are real XState destinations. Eight are protocol/routing constructions in `giveWay`, `restored`, `finished`, `refused`, `commit` (two), `advance`, and `aborted`; move target construction into machine literals. The other 13 are in mixed evidence/policy helpers (`actor.ts:445–920`); extract decisions without lifting context mutations out of the machine. A3 misses eight bare paths in `restingFor` (`339–366`): classify stored state there, map paths inside `restore`, and witness all eight branches. `step.ts:101,167,303` uses “target” for review content, not routing.

**Deltas not explicit in the draft:**

| Span | Proposal · risk · proof |
| --- | --- |
| `actor.ts:1266–1353,2035–2104` | L2: 69/61 nonblank lines. Extract render decision and rest priority, retaining reply enqueue in transitions. Observable; S1/S4, mutant swapping deletion and verdict priority. |
| `step.ts:183–343`; `state.ts:1–473` | L2/L1: extract named step checks and the cohesive step vocabulary/codec (`state.ts:13–125`). Observable/wire; policy equivalence and `test/contracts.test.ts:281–307`. |
| `actor.ts:1461–1477,1978–1985` | A10: four reply states share restoration, not their actions. Consolidate only if reply precedes clear; test one reply per outcome, including deletion. |
| `state.ts:251–256,451–459` | A11 round arithmetic is domain logic, not a scheduler; retain it. Internal; existing rewind/cap tests. |

A2 confirms 18 fields; the manual audit supplies indirect and Office readers. A13 hits are schema references or pure `settled` calls, not writes/waits. Generic strings, optional-schema repeats, and private collisions do not justify abstractions.

No edits, delegation, or test execution.

## W2-e

### Covered

- **E1/E3:** A5 finds `invocations`, `steps` and its inner Set; A11 finds both write increments and Office’s separate `sent`. A6 confirms `logic.ts` (1,781 lines), `makeDesk` (530 nonblank), ShipDesk (31 operations), and oversized Office/storage functions.
- **E4/E5:** A12 locates reply, evidence, render and submission branches; A9 finds `JobKind`. A4 catches notice grace, trigger/input times and terminal/settlement parameters. A8 finds the duplicated Advance/Start mode schema: consolidate at the W2-d protocol seam.

### False positives / duplicates

- A5: `logic.ts:750–759` and `office.ts:561` are call-local Sets; `logic.ts:558` is part of the `steps` finding, not a separate owner.
- A11: `evidence.ts:127,206` and `logic.ts:1285` are history slice offsets, not mutable counters.
- A13: trigger fields and `desk.settled` are not actor waits. Storage/admission joins are real waits, but not cross-family asks; the detached reconcile tell is not joined.
- A4/A7/A8: prose/raw command text, private name collisions, `role: "user"` vs `type: "user"`, and unrelated optional strings do not warrant shared types. Nested L2 hits for `decided` describe one extraction.

### Missing concrete findings

| Span | Proposal · risk · witness |
| --- | --- |
| `office.ts:118–119,161–178,340–347` | Admission/busy/handover/status selectors · observable · reject direct reads; preserve F3a and status fallback. |
| `logic.ts:437–630,808–878`; `office.ts:142–156,351–373` | Separate invocation cleanup, close signal, reply waits and write join; preserve finalizer order · observable · F5 plus reload during manual admission. |
| `logic.ts:849–878,995–1028,1429–1495` | Declare Ship→Review wait; distinguish idempotent stamp repair from never-resend prompt recovery · observable · A7/I4b/P2a. |
| `logic.ts:1054–1781`; `evidence.ts:110–267` | Declare 19 output schemas; distinguish exact-ID admission from turn proof and preserve reason precedence · observable · reject last-turn-only mutant. |
| `office.ts:76–84,411–437`; `logic.ts:948–961,1072,1397`; `state.ts:139–174` | Preserve numeric handover/storage, including `awaiting` values · observable · bidirectional fractional/range-edge cases; reject `Int` codec. |

No edits, delegation or witnesses run.

## W3-a

- **A6 `index.ts:68–181` — confirmed L2 breach (106 nonblank lines).** Separate ordered host registration from Station-duty construction. **Observable risk:** changed registration order, early startup, or a different activation scope.
- **A13 `:87` `report.autoReport` — intentional wiring.** Binding waits for unattended filing through Report; the root does not. **Observable risk:** misattribution hides a wait edge or cycle.
- **A13 `:87` `ship.sealed` — intentional wiring.** Binding waits for Ship’s new-seal handling. **Observable risk:** detaching or reordering changes handoff.
- **A13 `:152` `applySessionEvent` — real bounded wait.** Station routes Ship before Review; Dispatch posts and awaits `settled` (`events.ts:169–196`). **Observable risk:** detaching changes failure/replay semantics.
- **A8 `:65` session struct — not a merge candidate.** Ship needs only the named session; Review can also resolve the parent (`events.ts:510–534`). **Observable risk if conflated:** wrong reconciliation target or losing the missing-session no-op.

Read-only; no new runs.
