# Seal: the door's shared steps

## Activation ownership

`sessionsBase` composes existing activation capabilities, not new services. `doorSteps` captures the Records load, lazy ledger load and commit operations, the ToolCatalog, and the routing attendance function. These captures have no finalizer, lifetime of their own, or process-wide state. Routing still owns session hints and attendance; Binding still owns marker writes. The transitional `Sessions` declaration and the six public service IDs remain in place. All live projections come from the same Review family.

The door passes a loaded seal and a lazy ledger effect to the transition. Write admission allows a checkpoint to reach Records before the transition proceeds, and the final revision is still committed separately. Read-only admission runs the body but neither write; skip admission runs no body. An empty write revision still asks Records for its version. Only tool writers attend the loaded seal and ask ToolCatalog; the catalog read precedes sampling the phase at admission. The latter is not the caller's start time or queue admission. `door.ts` owns the decision.

## Door execution and posted completion

The Review provider is responsible for scheduling and notification. A holder-inline mutation stages, commits, and adopts in place; other writes run on the notified Review, with its existing cancellation and reply rules. The read port works on the committed seal (live with a local holder, stored otherwise) without queuing a command; it attends and admits before running the body, and never saves a revision.

Hooks and the tap register a posted write on the Review's queue. It belongs to the activation from then on. Stopping the wait does not cancel it. `settled` observes the outcome, and `afterHandled` completes only after the actual outcome callback. Reconciliation is a separate notification: a live Review hears it without a wait behind the current command; if no local Review hears it, its next writer inherits the owed mark. In contrast, a local `takeOrigin` waits for the actor's one-shot take.

## Filing, observation, and close

Both report operations hand off to the same Review's filing state. `report` supplies the caller and prose, checks gates and freshness, and either records a protocol hold or returns the Markdown (already saved if reported). `autoReport` handles owner-checked abandonment or expiry after the grace period, rechecks eligibility in the writer, and leaves a reported seal alone.

An observation streams the committed seal and its budget phase as each changes, ending at the reported seal. A read failure ends that stream with the error; interrupting one observer does not stop the Review. Observation follows the holder but never takes the writer from a different activation.

Review close stops outstanding children without resuming them, releases hints naming the closed seal, and tells the owner's Binding to clear the marker only if it still names that seal. It does not wait behind Binding; where no clearer is registered the provider compares and clears directly. `notify` is different: it makes a synthetic notice for the owner without resuming a turn, using the unchanged supplied ID for host deduplication; with no owner it does nothing.

## Launch origins

Review records the parent and call for the launching seal. Open launches include those on reported reviews: the holder can linger just long enough to stop rather than adopt a late child. `takeOrigin` takes the live actor's origin once when hosted here and otherwise takes only the process hint. It never claims, brings up an actor, or reads Records. An absent or already-taken origin is still absent.

## First commit and response

Records owns the uninterruptible revision commit: report and seal together, seal and ledger as a pair, or either alone, with the resulting version. `openReview` needs Records, not a host session. The capture runs in the directory reserved for the requested ID and hands back the first seal, ledger and typed output. A failed or stopped attempt with no committed pair removes the directory, but a written pair journal survives. The caller receives the original output, committed seal and store version. The role-dependent budget footer is a response concern and writes nothing.

## Verification and joined seam

The reported quiet/takeover/Ship test and queued-lockdown test in `test/review-targets.test.ts` reuse the baseline admissions recorded in `seal-sessions.md`. The Review actor's existing capture and recovery-wake tests cover journal survival and checkpoint sequencing; the new fixed footer test compares a known role, absent or unknown callers, and reported text.

The before-switch proof passed at `d93671ff72b3530d2cddeb7a86da73ed1e172a2f` (`w1-e/door-steps-v1`, 10,000 cases). It compares the old `036ea5b` closure and the extracted steps on the same writer, phase, ownership, reported status, transition and revision inputs, checking exact result and ordered effects. `19c7526` failed to construct the fixture without lazy hint enumeration; `0c60a3d` passed the comparison but hit the existing G5 fixture anchor in `check`. `d93671f` uses the canonical relocation hunk and passes both the comparison and the focused G5 test.

The after-switch driver passes the same 10,000 cases with the canonical hunk present: it compares the unchanged old closure with `sessionsBase` wired to `doorSteps`. The eager-ledger mutant fails at case 0 and the read-only checkpoint mutant at case 4. The temporary driver does not belong to the cutover tree. Only the Layout manifest changes in the lane; integration owns regeneration of `ARCHITECTURE.md`.

The standalone switch needs the Records `load`, `loadLedger` and `commit` contract and does not change `openReview`'s `create`/`commit` pair. The native split still routes the revision-level commit through Records, where it dispatches publication or RecordWrites and reads the version uninterruptibly. At the shared root keep its `skips` and `writes` predicates and its Records, RecordWrites, Host, session hints and split Git wiring. `doorSteps` needs none of the Git, marker-writer or holder/observer capabilities. Do not substitute the standalone Claims/Records providers for the native root.
