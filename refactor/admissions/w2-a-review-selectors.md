# Review selector expansion

Source parent: `963dbb00b270fa1a097380f21602cd4ce12bf594`. `actor.ts` is byte-identical to `sem-base` at this parent. The selector expansion does not alter the machine, Bureau, Observer, ports, or process tables.

| Projection | Exact contract |
| --- | --- |
| `activeStatePaths(snapshot)` | Dotted leaf paths in the snapshot's traversal order. |
| `announced(snapshot)` / `sameAnnouncement(a, b)` | Committed seal and `open.window.*` leaf, including `overdue`; equality requires both seal identity and equal leaf. |
| `liveReviewLaunches(actor)` | One synchronous sample. Active actors contribute plain `{ id, launches }`, even with no launches. Stopped actors contribute nothing. |
| `hasLaunchesOf(actor)` | Checks launch count only. The Bureau's preceding lookup is the lookup; this must not add a second liveness filter. |
| `tookOriginFrom(received, requestId)` | Plain boolean from the snapshot acknowledged by this send, looking for that exact request ID. Typed send failure gives `false`; interruption is not a false receipt. |
| `awaitReviewStopped(actor)` | Waits for actual stop, not idle; swallows the typed wait failure, not interruption. The Bureau still owns the reply race, deadline, and cleanup. |

The frozen launch hint, remote exclusion, and reply race still belong to W2-b. `tookOriginFrom` does not initiate another send, acquire a writer, or sample the actor after delivery.

## Witnesses

- Unmodified `sem-base`: `review-launches.test.ts` and `settings-prefix.test.ts`, six passes on an archived source copy with the workspace's installed dependencies. Log: `$TMPDIR/opencode/w2-a-selector-baseline-02.log`.
- Candidate: four `selectors:` tests in `test/review-actor.test.ts`, using the real Review routing with held invokes. Log: `$TMPDIR/opencode/w2-a-selector-focused-02.log`.
- Matched runtime negatives: one source substitution per child process through Node's `registerHooks`; no worktree writes. Each exited 1 on its named assertion.

| Negative | Log (`$TMPDIR/opencode/`) |
| --- | --- |
| Wait for idle instead of stop | `w2-a-selectors-red-idle-is-stop.log` |
| Exclude active reviews with zero launches | `w2-a-selectors-red-omit-empty-review.log` |
| Filter again on liveness while projecting linger | `w2-a-selectors-red-linger-rechecks-running.log` |
| Return a receipt for any taken ID | `w2-a-selectors-red-any-receipt.log` |
| Deduplicate by seal identity alone | `w2-a-selectors-red-dedupe-by-seal-only.log` |

The follow-up starts the stop waiter immediately while the Review is idle and checks the subscription's pending fiber before any transition. Interrupting that waiter leaves the actor running; a later waiter completes on yield; an already-stopped actor completes synchronously; and a separately scoped Review wakes its waiter on scope close. The receipt witness also sends `Effect.interrupt` through `tookOriginFrom` independently of the stopped actor's typed failure. The four focused tests passed (`w2-a-selectors-corrected-focused.log`); idle-for-stop failed at “a resting Review writer is not stopped,” and catching the interrupt failed at “interruption is not a false receipt” (`w2-a-selectors-corrected-red-*.log`). These retain, rather than replace, the initial results.

The current G3 checker accepts the actual selector calls and rejects both a curried callback handed a Review snapshot and a snapshot escaping in an array (`w2-a-selectors-structure-supported.log`). The matched `Effect.raceFirst(…, waitFor(actor, () => false).pipe(Effect.ignore))` compiles and is not a G3 denial at this parent (`w2-a-selectors-structure-race.log`, coordinator observation `b7082f3:snapshot-observations.log`). The contractual stop wait belongs inside Review's selector module; the runtime witness detects substituting idle for stop.

## Root reader inventory before structural work

| Baseline field | Reader and lifetime |
| --- | --- |
| `accepted` | Mailroom selectors (`acceptedNow`, `receipt`); callerless filing keeps it. Root command receipt. |
| `asking` | Settings enqueue, completion/error, and closing drain. Shared mutable pending IDs; cannot be an immutable input. |
| `at` | Window timers and classification, freshness resync and adoption. Root clock anchor, not a live wall-time sample. |
| `cancelled` | No reader other than its append-and-trim. Cancellation is the `trip` action, not this history. |
| `due` | Startup, root reconciliation, watch and overdue producers; work consumes coalescing bits in order. |
| `filing` | Only the two filing invokes. Move to filing state input without changing which requests are accepted. |
| `id` | All invoke families and launch projection. Root identity. |
| `launches` | Root origin operations, live projection and closing linger delay. Initialized from the stored seal, not rebuilt on every adoption. |
| `line` | Frozen settings lookup only; `undefined` can be a successfully frozen value. Frozen state input. |
| `loadedAt` | Watch only. The immutable activation sample is not the Bureau's current armed time used by probe/wake. |
| `refresh` | Only the two refresh invokes. Refreshing state input. |
| `seal`, `version` | Multiple parallel regions and committed/bulletin/staleness selectors. Required held variant; transactions can update either independently without re-entry. |
| `serving` | Capture and the two transaction invokes. Filing and refresh already carry their request ID. Capture/transaction inputs, not shared serving state. |
| `taken` | Root take-origin receipts, last 16. Lookup against the exact `sendAndAwait` snapshot. |
