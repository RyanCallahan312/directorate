# Station and writer process capabilities

## Handover settlement cannot remove a successor's work

Only matching release ends writer authority. Requesting handover starts or joins the incumbent's native Promise, not a second authority transfer. An interrupted asker withdraws only its own wait. Release removes the pending Promise even if it does not settle; late settlement compares Promise identity so it cannot clear a successor's handover.

The regression `late settlement of a released writer's handover leaves its successor's native handover shared` passed on `sem-base` (with its then-unbranded epoch arguments). Replacing only the identity comparison with `if (true)` failed at the expected assertion: two requests entered the successor's thunk instead of one.

## Claims slots and cleanup owners

All three slots use an own property descriptor and install with `Object.defineProperty(..., { value })`; the descriptor is non-enumerable, non-writable, and non-configurable. A fixed slot with invalid contents causes the attempted installation to fail. The writer and carryover slots check `layout: 1`; the bulletin recognizes a native `Map`, with no wrapper or layout. The compatibility layer obtains the writer slot before the carryover slot. A bulletin slot is not opened until an announce or subscribe effect is run.

| Slot | Native entries | Lifetime and cleanup |
| --- | --- | --- |
| `claims@1` writer authority | `family:id → holder`, `epoch`, Promise thunk and pending native Promise; fenced epoch set | Same-holder reacquisition refreshes its thunk unless fenced. Matching holder release removes its four entries; drained-epoch release removes only that epoch's claims and fence. Missing epoch for an extant writer decodes as the empty activation string; an empty holder token is not absence. A late Promise does not clear a successor's Promise. |
| `claims@1` session hints | Parent session by child, seal by session | Independent insertion-recency maps, each capped at 4096. Live child creation hints the parent before sharing; accepted deletion forgets after both shares. Seal removal compares the stored hint; boot fills only absent hints. The durable seal/host evidence, not the hint, determines authoritative routing. |
| `owed@1` writer carryover | Launch hint by call, family text by claim key, reconciliation set by claim key | Takes consume their exact keys. Replacement refreshes recency for the two maps; repeat marks do not refresh the set. Each caps at 4096. No scan or activation-wide purge. |
| `bulletin@1` change invalidation | Claim key → set of subscriber wrappers | Invalidation has no payload. Registering the same callback twice creates two entries. Removal clears only its own entry and the same empty bucket. Listener exceptions do not stop later listeners. |

No slot contains an actor, Effect value, or class instance. The scopes of waiting fibers are not the lifetimes of the claims or of shared Promises. Process death removes all these slots; overlapping activation/module reload does not.

The regression `the native authority slot distinguishes an empty holder token from absence and falls back for a missing epoch` passed on `sem-base` with then-unbranded epoch arguments. Changing the first missing-epoch fallback from `""` to `"default"` made the assertion fail with `["default", ""]` instead of `["", ""]`.

## Writer authority is independent of session routing

`ClaimKey` is `<family>:<id>`: `review` uses a seal ID, `ship` and `binding` use host session IDs. The parser can answer whether arbitrary colon-prefixed text names a known family. `ClaimHolder` names both the activation and a particular writer within it. The claim door grants an unfenced free key, or refreshes the incumbent's thunk when the same writer claims again. Another writer receives the incumbent identity; a fenced activation receives a refusal even for its own held key. Lists by family report only live writers; the seal list is used by retention to keep their records. A release reports whether it found the exact writer. Drained-epoch cleanup returns the removed keys, preserves claims from other epochs, and clears its own fence only after that activation has stopped for good.

A session lookup hint carries no writer authority: it may be refreshed, evicted, or rebuilt from boot evidence. Snapshotting the hint map does not consume it. The parent entry represents the host's child-creation event, not lineage established by a writer. Launch hints are separately consumable by the named tool call, and unreconciled work is carried by the next writer for the named claim key, not any writer that sees it at startup.

## Change signals and carryover

A writer announces after a commit or a relevant phase move. Observers answer the invalidation by re-reading authoritative state, rather than trusting a snapshot from a different module copy or polling the store. A stop announcement follows claim release. Announcements execute every independently registered subscriber even when an earlier listener throws. The unsubscribe thunk applies to one registration, not all subscriptions with that callback.

When a queued hook or tap write never ran before the writer stopped, the next writer for that claim takes the reconciliation mark and recovers from the host record. The family which writes a handover body also interprets its opaque text; this slot does not retain a live writer or any actor state. Claim authority, these deferred duties, and the process event queue have independent lifetimes.

## Station activation and admission

Station is one actor per Location activation. Only `leased` resumes the Mailroom. Otherwise Station closes the acquisition scope and stands by, with an explicit reason: another live server, an unavailable lease, or loss without a known successor. Retry waits 15 seconds. Active runs three parallel regions: boot, tap, and lease watch. The watch receives the current grant's token in state input.

Boot waits for the Mailroom to take commands, at most the close deadline, because a resumed activation could still be standing down; failure is logged and retried after 15 seconds. Admission waits until ready, failed, standby, or closing. Tool deadline expiry before startup has decided reports “still starting”; a failed scan reports “not ready.” Known standby error includes the peer PID/host when known; a lease failure retains its diagnostic. Hooks can serve before boot is ready, but remain inert outside a live grant or when the 10-second hook wait expires. Gate answers are about Station; the Mailroom separately decides whether it can actually take commands. Tap processing does not make a boot-ready tool unready.

The plugin composition root supplies the upward lease, boot, and tap duties only after slices have registered. A host's `Location.Ref` is converted to its unchanged JSON key, including workspace identity. Tests can construct a Station at an exact raw key independently of a host.

## Station resource lifetimes

The attempt lease scope is a sequential child of the Mailroom's `afterDrain`, never of the Station scope. A grant retains it; refusal/unavailability closes it at once. Deposition unregisters the tap and surrenders that scope to the Mailroom-owned stand-down worker, which closes it only after the actual writers have stopped. Station separately joins that worker for up to 30 seconds, then samples the new holder if any. A timeout does not hurry the worker or close the lease early. Host shutdown fences and waits at most 30 seconds for the Mailroom to drain. Station's own final state does not itself close the activation.

The activation retains the start Deferred and quiescence probe; a ready but busy tap can keep the probe nonquiescent.

The subscribed pull fiber and buffered event chunk belong to one subscription's stream scope. The distinct activation-local envelope table stores the next token's host payload (or a subscription marker) and the gate which admits another pull. Marking and handling settle the exact completed token. Stopping the actor discards these local resources; they do not cross reload. Reconciliation and missed-share workers belong to the Station scope, not the stream pull or an ephemeral invoke.

## Station teardown order

`Station.start` reads the host's duties and registers its stop last in the host registration scope. At an earlier host registration finalizer, the tap is already unregistered. If the host closes first, Mailroom still takes commands at that finalizer. If Mailroom closes first, its separate `beforeClose` callback unregisters the tap. In both orders the lease is released by Mailroom drain.

Unregistering the tap is not the same as stopping its stream or actor. With distinct construction, host registration, and Mailroom scopes, the captured construction context wins for actor creation, as on `sem-base`. In both orders `station.serving` stays true until the construction scope closes and tears down the stream. The two `Station unregisters its tap in order` cases in `station-tap.test.ts` exercise those orders with a real Station and Mailroom; the Mailroom-first case also distinguishes host-supplied duties from a conflicting Layer service.

## Tap receipt and recovery order

The stream opens before marking the gap: the open pull can already receive host events while the marker gate is closed. There is no replay cursor. One `SUBSCRIBED` is emitted before any `ITEM`; pulls, including observation of EOF or failure, cannot outrun the marker gate. Receiving `SUBSCRIBED` makes the next subscription a reopen and passes the current first-open/reopen decision to marking; a new lease grant resets that state. Backoff is five seconds after normal end or failure. Resubscribing does not reorder tap membership. The gap worker starts before replay, continues in its Station scope if the join times out, and reports its own non-interruption faults.

For a decoded creation, hint the parent before sharing. A local or unnamed shutdown drains instead of sharing; a foreign named shutdown does not drain or share. Shutdown classification precedes the eligibility check. An ineligible tap neither replays nor runs normal shares. An eligible normal event replays owed Review events first (even when its live ID will be a duplicate), then consults first-hearing, then runs Ship's share and Review's share, in that order. A deletion forgets the parent after both shares. Failure or timeout logs against the exact share and forks a missed mark; normal progress continues. A share succeeds at the admitting writer's ownership boundary, not necessarily at immediate adoption; Review's bounded join is not detached just because the post owns its write.

One 30-second opening window is shared by gap marking and replay; the first live item's replay reuses it when its clock sample is not later than the cutoff, including exact equality. An expired or absent window gives that item a fresh replay window. Live shares each have their own bound. On interruption, a partly handled row remains owed with all unvisited rows. A bounded share that returns through its recovery counts as visited. The next pull starts only after the marker or route receipt releases its gate.

## Native tap slots

`heard@1` has a native set and FIFO order of up to 512 different, present event IDs. A duplicate does not refresh order; the first eligible activation that records the ID gets both live shares, even over different Locations. An absent ID does not touch the ring. This is deduplication, not proof of a commit.

`owed-events@2` keeps exact host event references, Location keys, and native epoch numbers. Its global cap is 512. Append and take prune age at least 10 minutes, with no coercion of old numeric values. Only the owing Location can take its rows, in order; other kept rows stay queued. Review replay bypasses both live dedupe and Ship. Putting unfinished rows back prepends their original rows and trims to the newest 512; it never refreshes their ages. The independent reconciliation mark is not removed by payload eviction or expiry.

The owed queue is for Review work which did not run during drain, stand-down, or handover. A host-record scan cannot recover every callback's input (for example, inbox queueing, delivery or cancellation); the raw event survives because reapplying the Review share is safe if it turns out the write already ran. Replaying a foreign Location's row could start a writer no local demand requested. The queue is distinct from live deduplication and from the claim-key reconciliation mark.

`taps@1` stores registration order of native activation strings per Location. Registration of an existing epoch retains its place. Unregister removes only the named epoch and drops its empty bucket. The newest eligible tap is checked before starting replay, not held as a lock across any await. These three slots are lazy and install once with frozen descriptor flags; their layout checks alone determine acceptance.

## Named shutdown fixture admission

`a named shutdown addresses the whole Location and neither foreign nor local shutdown reaches a share` passed with `node --test --test-name-pattern='whole Location' packages/opencode-directorate/test/station-tap.test.ts` on `sem-base`. A foreign workspace on the same directory is not the activated Location. Changing only the named-shutdown classification to return `true` failed: the foreign message drained the Station and leaked neither later live share; the first share log was `[]` instead of the live event ID. The local message must fence and reach neither share.

## Pre-switch comparison

The temporary comparison driver `refactor/admissions/w1-b-equivalence.mjs.txt` ran against actual `sem-base` Claims and the draft split capabilities instantiated on the same installed Effect runtime: 10,000 cases with seed `0x571b09`. Each case ran old then new using the same keys after exact cleanup, comparing grants, incumbent/fenced outcomes, hinted and consumed values, bulletin delivery, and native handover requests. It separately compared 10,000 windows computed by the old numeric decision and the draft `DateTime.Utc` decision, including equality, expiry, fractions, `-0`, and finite epochs outside JavaScript Date's printable range. All comparisons passed. The test is sequential and does not substitute for the real reload and interruption suites.

To repeat, copy the driver to a `.mjs` in scratch and run `node <driver> <candidate repository root> <sem-base archived root>` with both package installations resolving to the same Effect package, as in the existing overlap admission.

The second temporary driver, `refactor/admissions/w1-b-live-route-equivalence.mjs.txt`, runs the real Station actor from each copy on one 10,000-event schedule (seed `0x5e71b0`). It varies named foreign shutdown, child creation and deletion, absence/duplication of live IDs, and duplicates crossing the FIFO horizon. It compares the ordered Ship and Review share traces, including whether the parent hint was visible to each share. Both sides held an empty-but-valid lease token. The old and cutover copy produced 15,477 equal records. Run this driver with the archive root first, then the candidate root. It does not generate failed shares or reload handovers, which the permanent fixtures cover.

## Draft control evidence

The exact re-pinned cases `D1,D4,A2,A4,A6,F2,H1,N7,N7b,Q1,Q2,Q7,Q9,V1,V2,W1,W2` reported 17 caught from a green scratch candidate baseline. The shared cutover additionally re-pins `I3` (stop announcement after claim release) and `H4` (boot restores dispatch hints), without changing their guarding tests.

## Subscription receipt and ledger witness admissions

Run the owned cases with `bun run --cwd packages/opencode-directorate test:file --test-name-pattern='replacement stream ends early|failed first pull|live heard slot|owed payload expires' test/station-tap.test.ts test/owed-events.test.ts`.

| Witness | Baseline positive | Matched negative |
| --- | --- | --- |
| Station counts `SUBSCRIBED` before marking completes if a replacement stream ends early | `sem-base` sees first then reopen via a provided stream logic that ends after its first marker is received, while marking is held. This stubs a registered logic rather than sending an impossible external `ITEM`. | Assembled tree `ca3ff90` counted on marking completion: `the next marker is a reopen`, `false !== true`. |
| The real tap holds even a failed first pull behind its marking gate | `sem-base` keeps one subscription while gap is held, then reopens after the five-second backoff with `gap(true)`. | On `sem-base`, bypassing `Deferred.await(last.value)` for the initial marker produced two subscriptions during marking, `2 !== 1`. The old assembled candidate passes this case, confirming that its marker-commit mismatch was not ordinarily reachable through the real stream. |
| The live heard slot installs only on an ID-bearing event that reaches deduplication | `sem-base`: absent on import, tap opening and an ID-less live event, then fixed own descriptor on the first ID and the same native table after close. | Eagerly calling `heard()` on import fails `import did not install it`. |
| Owed payload expires at ten minutes while its writer reconciliation mark remains | `sem-base`: exact ten-minute boundary expires the payload, but taking the independently marked claim still returns `true`. | Changing `keptAt` from `<` to `<=` at the cutoff retains the event and fails the empty queue assertion. |

## Ledger closure

The final ledger covers 153 W1-b rows: 60 properties, 34 branch decisions, 21 protocol agreements, 15 redundant-comment discards, 12 modes, 6 values, 3 regressions, and 2 durations. The last pass transferred 53 retained comments and retargeted three existing witnesses. New or strengthened fixtures ran on both `sem-base` and the candidate, with the old Claims and Station APIs adapted only in the baseline test harness.

| Rule | Matched negative on `sem-base` |
| --- | --- |
| Claims and carryover keep separate native tables, lazily installed and never replaced. | Making either `claims@1` or `owed@1` writable fails its own descriptor assertion. Swapping activation IDs and writer tokens fails their native map assertions. |
| Parent and seal hint maps each retain the newest 4,096 rows. Carryover replaces, bounds, and consumes the value by its exact launch or claim key. | Bypassing retention for either hint map lets its oldest row survive. Preserving old handover text returns it instead of the replacement. Omitting either take deletion makes that value observable a second time. |
| A listener can subscribe twice with independent unsubscribe thunks. | Using the callback as the set entry collapses the two deliveries. Deleting an empty bucket without checking its identity lets a stale thunk erase its replacement. |
| Interrupted replay puts untouched row objects back ahead of later arrivals; both live shares get the original host object. | Appending put-back rows fails ordering. Cloning the Review event fails identity. Using the default share timeout instead of the remaining replay window delays a fresh event beyond 30 seconds. |
| The lease watch uses the grant token; the production Gate is driven by Station. Faults in interrupted gap finalizers still warn, unlike plain cancellation. | Replacing the watch token fails the duty observation. Removing the production Gate lets a standby tool bypass refusal. Suppressing every interrupt-containing cause hides the gap finalizer defect. |

`v0.2.0` and `sem-base` passed the official overlap fixture in both activation orders. The Station inventory changed from 11 to 23 actual schema roots, each checked with 1,000 generated values; no other machine's inventory changed.
