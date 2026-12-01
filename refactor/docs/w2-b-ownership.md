# W2-b: Review bureau state, scope and finalizer ownership

Written before any closure cut (plan §2.2.1). Anchors are `packages/opencode-directorate/src/workflow/review/bureau.ts` at `963dbb0` unless a file is named. The audit rows (`refactor/audit/W2-b.md`) cite `sem-base` lines; this table re-anchors them on the Wave 2 start.

## Activation composition (one per activation; frozen)

`make(armedOnBuild)` (`:207`) runs once per `Layer.effectContext` build (`layerOf`, `:1700`). Everything below is created there and dies with that build's scope. There is **one** `family.register` (`:541–615`), **one** `ReviewDesk` (`:510`), **one** `ready` (`:489`) completed with the six-tag `ports` (`:1556`) before `ReviewBureau` is published. Every capability service that the split introduces closes over this Office, this Desk and this `ready`; none registers, builds or allocates its own.

| Local | Kind | Owner after split | Scope / lifetime | Who adds / sets | Release / finalizer | On reload |
| --- | --- | --- | --- | --- | --- | --- |
| `base`, `store` (`:208–209`) | dependency | Layer input (`sessionsBase`, `Records`) | activation | Layer | provider's own | rebuilt |
| `mailroom`, `claims`, `hints`, `carryover`, `bulletin`, `host`, `git` (`:210–216`) | dependency | Layer inputs | activation; process tables underneath (`WriterClaims`, `SessionHints`, `WriterCarryover`, `ChangeBulletin`) are **process-owned** | Layer | provider's own | process tables survive; references rebuilt |
| `myRepo` (`:219`) | memo `Effect.cached` | `ReviewReconciliation` (home rule) | activation | first `isHome` run | none | recomputed |
| `built` (`:232`) | clock sample `number` (EpochMillis) | activation arming | activation | build | none | new sample |
| `armedAt` (`:239`) | `Deferred<number>` | activation arming | activation | `arm` (`:245`): **Deferred first, then `Ref.set(loaded)`** | none | new, unarmed until armed |
| `loaded` (`:242`) | `Ref<number>` | activation arming | activation | first `arm` only | none | new |
| `clearer` (`:255`) | `Ref<Option<ClearMarker>>` | `SessionMarkers` composition | activation | `markers.clearWith` (`:1675`), a plain `Ref.set`, installed by Binding (`binding.ts:1418`) after its own family registers | none; the clear itself is `mailroom.detach` (root-owned, never joined) | new, `None` |
| `jobs` (`:257`) | `Map<RequestId, DoorJob>` | `ReviewJobs` (door) | activation Office | `command` (`:652`), `post` (`:716`), `capture` (`:839`) | `desk.take` gets **and** deletes (`:530`); `command` caller `ensuring` deletes only a still-queued body and then its latch (`:659–665`); `post` `heard` does the same (`:697`); `capture` `ensuring` (`:862`) | not transferred; never retried |
| `cancels` (`:259`) | `Map<RequestId, Deferred<true>>` | Review cancellation latches (door) | activation | `command` (`:653`), `post` (`:715`), `typed` (`:757`), `capture` (`:840`) | job's own answer (`forgetLatch`, `:644,:725`); capture's answer (`:824`); never-taken cleanup (`:663,:698,:863`); typed caller `ensuring` (`:763`) **and** `file`/`refresh` `ensuring` (`:455,:487`) | not transferred. **Not** Binding's `latches`: release rules differ |
| `captures` (`:261`) | `Map<SealId, RequestId>` | `ReviewCapture` | activation | `capture` (`:841`) | `hydrate` takes **and** deletes before deciding to read disk (`:550–551`); capture `ensuring` (`:859`) | not transferred; Binding's durable intent recovers |
| `reading` (`:263`) | `Set<SealId>` | `ReviewObservation` quiet-start marks | activation | observer `adopting` (`:1130`) just before `office.observe` | `hydrate` consumes (`:560`); stream `tap`/`ensuring` (`:1137–1138`) | not transferred |
| `doors` (`:265`) | `Channel<true, never>` | `ReviewDoor` | activation | `office.ask/post` | Office forgets at exit | new |
| `lines` (`:268`) | `Channel<Option<string\|undefined>>`, `HOOK_DEADLINE` | `SettingsLine` | activation | `lineOf` `open` (`:1334`) | `settingsLine` `ensuring(lines.forget)` (`:1369`) | new |
| `reports`, `autoReports`, `refreshes` (`:274–280`) | channels, `TOOL_DEADLINE` | `ReviewDoor` typed filing/refresh | activation | `typed` via `office.ask` | Office forgets at exit | new |
| `services` (`:283`) | captured `Context` | `ReviewDoor` typed filing/refresh | activation (not the caller's context) | build | none | rebuilt |
| `never` (`:371`) | `Deferred<true>`, never tripped | callerless deadline filing (door) | activation | build | none | new |
| `ready` (`:489`) | `Deferred<Context<six ports>>` | activation composition | activation | `Deferred.succeed(ready, ports)` (`:1556`) | none; `hydrate` awaits it **inside the Pump resource scope** (`:548`), never during Layer build | new |
| `asked` / `nextRequest` (`:501–508`) | counter → `${epoch}:${kind}:${n}` | activation request-id allocator (capture, settings, origin) | activation | `capture` (`:784`), `takeOrigin` (`:1314`), `settingsLine` (`:1364`) | none | resets with new epoch; disjoint from Mailroom ids |
| `desk` (`:510`) | `ReviewDesk` | activation composition (W2-a owns the tag) | activation; provided to the Office (`:615`) and to capture's job (`:835`) | build | none | new |
| `office` (`:541`) | `KeyedActorFamily` registration | activation composition | activation; each actor's resources live in its Pump scope | build | Pump: closes the announcement fiber (`:582–593`, `forkScoped`) before releasing the claim, then announces stop | new |
| `recordWrites`, `discovery`, `publication` (`:1375,:1574–1575`) | dependencies | `ActiveSeal`/`ReviewReconciliation` | activation | Layer | provider's | rebuilt |

## Per-operation state (never in a table)

| State | Operation | Release |
| --- | --- | --- |
| `reply`, `cancel`, `taken` | `command` (`:632–634`) | caller `onInterrupt` trips **its own** latch (`:658`); `ensuring` cleans a never-taken body |
| `reply`, `settled`, `cancel`, `taken` | `post` (`:681–690`) | `heard` cleans a never-taken body, then `then(outcome)` and `ensuring(Deferred.done(settled))`; `afterHandled` and `settled` are the **same** effect (`:736–738`) |
| `cancel`, `issued` | `typed` (`:751–752`) | caller `onInterrupt` trip; `ensuring(forgetLatch(issued))` |
| `caller`, `cancel`, `requestId`, `reply` | `capture` (`:780–808`) accepts Binding’s optional `latch?: Deferred<true>` and allocates its own only when none is supplied (`:780–783`). | `raceFirst(reply, stopped)`; `onInterrupt` trip; `ensuring` deletes `captures` and a never-taken body |
| `latest` (`logic.ts:221`) | `behindInnerDoor` | dies with the invocation |
| observer `sink`, callbacks, `heard`/`unsubscribe` | `observe` (`:1074–1173`), `elsewhere` (`:984–1060`) | stream scope; `addFinalizer(unsubscribe)` (`:994`); per-grace `ensuring(unsubscribe)` (`:1151`) |

## Cancellation and reply invariants carried by every cut

1. An interrupted caller trips only its own latch. `desk.cancel` completes the existing latch or does nothing (`:511–516`).
2. Work runs under `uninterruptibleMask`; only `guard`ed work races the latch, unless `whole` (RecoveryWake).
3. The answer is given before adoption inside the same uninterruptible region (`jobOf`, `:317–335`).
4. Timeout, stop and `YIELD` are not caller interrupts and never produce a second reply.
5. Reply, durable commit, adoption (`onDone`) and Pump release are four distinct observations.

## Waits (G5) and snapshot reads (G3) in W2-b code

- G5 = 1: the reconcile edge `reconcileLogic` → `settleChildren` → `door.mutate(embedded id)` while `InnerDoor.holds(input.id)` (W2-b-KEY). Same-id commits inline (`mutate`, `:899–907`); a mismatched id is an ordinary `command` on another key from inside A's busy state. **Open, no waiver.**
- G3 at the exact start pin: the coordinator remeasured 13 denials across the observer seal projection, bulletin projection, test state paths and launch/origin reads. Replace them through W2-a selectors, keeping the current lookup/order and no snapshot escape. The inline stop wait at `:1349` had no detector row; it still migrates to `awaitReviewStopped` under ratification §§4–5.

## Planned cuts (in order)

1. **Expand (this unit):** export the logic input and committed schemas at their original declarations in `logic.ts` (same objects). No behaviour change.
2. `ReviewJobs` + Review latches (door), with the release rows above verbatim.
3. `ReviewCapture` (`capture`, `captures`).
4. `SettingsLine` (`lines`, `lineOf`, `settingsLine`), adopting `awaitReviewStopped` when W2-a lands it.
5. `ReviewLaunches` (`launch`, `launchesBy`, `lingering`, `takeOrigin`) on `liveReviewLaunches`/`hasLaunchesOf`/`tookOriginFrom`.
6. `ReviewObservation` (`observe`, `elsewhere`, `reading`) and the independent observer.
7. `ReviewReconciliation` (`reconcile`, `told`, `gap`, `boot`, home rule).
8. W2-b-KEY: only after the falsifiers listed in `seams/review.md` §6 are reproduced on the candidate.

## Capture latch admission

`test/review-actor-port.test.ts` now checks that an already-tripped caller-supplied latch returns `CaptureCancelled` to the still-waiting caller and publishes no seal. The attempt yields once and can otherwise succeed, so the matched mutant fails an outcome assertion, not a timeout.

The unchanged test passed on `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`) in a private frozen install. Replacing only `latch ?? (yield* Deferred.make<true>())` with `yield* Deferred.make<true>()` in the original capture produced `Success` instead of `Failure` at “the caller hears cancellation.” Both runs used `node --test --test-name-pattern="pre-tripped capture latch" packages/opencode-directorate/test/review-actor-port.test.ts` under the shared lock.

Logs in `${TMPDIR%/}/opencode/w2-b-latch-admission.jWBzxE`: `baseline.log` SHA-256 `1f565859c0b0af9cbc742a48202c92305e28e74f0ee2739a52da44d2109d8557`; `mutant.log` SHA-256 `adc95df009a4faf38c8bc28e5cd3b5bc32ce92004f39e81a5fefa3aa937d6442`.
