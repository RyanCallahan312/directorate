# Review command boundaries

## Queued bodies and cancellation latches

The Review Office allocates one `reviewJobs` table and one `reviewCancellation` table per activation. Both use the existing `RequestId`; neither table mints IDs or survives reload. `ReviewJobs.take` reads and deletes the body left by a generic door command or a capture. An invocation that takes the body does not remove its latch.

For generic asks and captures, caller interruption trips the latch. Caller cleanup removes the latch only if it can still discard the queued body. Once the actor has taken the body, cancellation can still reach that invocation until the job's own completion forgets the latch. A post uses the same conditional discard in `onPostedOutcome`, not in the completion waiter's finalizer. `forgetReviewLatch` is a no-op for an absent ID; a root cancellation for an already forgotten ID does nothing. Binding's separate cancellation table has different owners and release points.

## Generic command admission and reply

`submitReviewCommand` registers the job and latch inside the Mailroom's event builder under the ID handed to it. The actor's `transacting` invoke takes that job by ID. `ReviewJobs` is the same service passed from the Bureau to both the transact and capture invokes.

A generic door job completes its own domain reply before sending the `true` receipt to Mailroom, and then forgets the latch. The receipt isn't the transition's output. `finished` distinguishes caller output, completion disposition, and optional committed seal and version. `answerOf` maps only success and keeps the original failure cause. `REPORT` and `REFRESH` use `gone` for an absent transition output, as when the caller stops waiting and cancels the guarded work. It is an interrupted Exit, not an ordinary refusal.

## Staging, commit and adoption

`reviewJob` runs in an uninterruptible region, including the commit and reply. The guard restores interruption only for the work passed to it unless `whole` is set (as it is for a recovery wake). If the latch wins, `latched` interrupts that guarded work and yields `None`; it does not race the later commit or reply.

`reviewDoorWork` runs `stage` (load, writer guards, transition) under the guard, skips `commit` on `None`, and commits the staged result otherwise. A transacted result includes a seal only from a completed commit. `adopted` prefers that commit's version; without it, it tries the store. If the version read fails, the result carries no replacement version: the actor retains its existing version and a later store look can try again. A version-only result need not replace the actor's seal.

## Posted completion

When Mailroom reports a successful receipt, `onPostedOutcome` takes the outcome from `bodyReply`; on receipt failure it uses that cause without waiting for a reply. If the pump stopped before the job was taken, `onPostedOutcome` can discard the queued body and its latch; it cannot do so once the invocation owns it.

`onPostedOutcome` passes the outcome to `then`. Only that callback's `ensuring` completes the `settled` Deferred, including when `then` fails. The returned `afterHandled` and `settled` both use `awaitPostedOutcome`, the same lazy wait on that Deferred. Leaving the wait unused, or interrupting a waiter, does not withdraw the post.

## Typed command admission

`submitTypedReviewCommand` registers a latch with the Mailroom ID, emits the typed event (`REPORT`, `AUTO_REPORT`, `REFRESH`), and waits on its domain channel. The caller's interrupt handler trips the latch and its finalizer forgets the ID. Filing and refresh capture the latch when their own invokes start and forget it on completion as well. Their guarded work can stop before commit; their commit and answer are not raced against that latch.

## Mutation and committed reads

`reviewMutation` uses the inline stage and commit only when `InnerDoor` holds the same seal, adopting the committed result in that invocation. Otherwise the command runs in the Review actor with the supplied transition's caller context. A quiet writer that skips an already reported seal gets no output. The inline and submitted recovery-wake paths keep their whole-work masking.

`reviewReads` uses the locally served committed seal when present and falls back to the store otherwise. It applies `attend` and the caller's admission guards before calling `body`. The read path does not submit a command, claim the writer, or write a revision, and does not wait behind a busy command.
