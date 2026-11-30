# Mailroom ownership and protocol

## Pumpable families

A keyed family fronts one live writer per claim key. Its Pump is itself a scoped Effect actor, not the writer's parent in the XState tree. The writer marks states that cannot admit a command as busy. An admitted event must carry its request ID and the writer must record that same ID. Transition receipt acknowledges delivery, not admission or an answer. A family cancellation trips cooperative cancellation in an admitted writer; it cannot leave a committing state early.

For an ask the Pump refreshes authoritative evidence, offers the request, and waits for the channel reply or writer stop. Offer retries use their own budget, and only a proved pre-admission stop can rehydrate. The writer's optional freshness probe supplies an event to adopt evidence from disk, and its optional yield event asks it to flush queued work before a flush stop. Explicit eviction does not flush. If the writer ends by itself, the Pump ends at its next idle point.

## Command budgets and failure

The tool deadline is 120 seconds from executing the ask, including admission and queueing. The Pump offers at most three times to a busy writer, requeues an unserved request at most three times and rehydrates once for a proven pre-admission stop. These budgets have distinct owners. The closer's 30 seconds bounds the wait, not ownership, and a requested flush gives the writer at most 10 seconds. After an actual reply, the Pump's settling wait can hold the next command; the caller only spends its remaining deadline on the epilogue.

`AskTimedOut` identifies the claim and request and names the read-back appropriate to its family. A command already committing may still finish. `NotAdmitted` means the writer ignored or remained too busy to take the request. `WriterStopped` means the admitted writer stopped without answering; the committed outcome must be read back, never replayed on its behalf. `MailroomClosed` means admission was refused; `ClaimContested` means another writer kept authority through the handover attempts. Neither envelope failure nor a refusal substitutes for a typed hydration error or the reply's own Exit.

## Pump queue and delivery

The FIFO admits ask, tell, and watch envelopes by request ID, or a close or step-down marker. Only claiming, hydrating and live Pumps accept entries. Claiming stops immediately for a close or if the last queued caller cancels. Hydration joins the claimant's own lifecycle; a close or handover waits behind earlier work once live. At idle `END` takes precedence, otherwise FIFO chooses the entry; watches care about live writer readiness and are served without waiting for other commands.

Cancellation removes only its queued ID; for a serving request it acts according to the serving leaf. A busy wait ends on cancellation rather than offering again. A tell counts as delivered after a send attempt even if its receipt stopped or was rejected; it is not replayed on that basis. An ask distinguishes delivery, actual admission, busyness and stop, then races the answer slot against writer stop. A settling Pump waits at most thirty seconds before the next offer. Stop or flush settles only the queued request IDs, requeueing those never served. Envelope bodies and completion signals stay outside context.

## Native inspection

The first copy installs `@rc312/opencode-directorate/inspect@1` as a fixed native slot. It records the aggregate dead-letter count and a map of activation IDs to synchronous quiescence thunks under `settled`, unchanged across module reloads. Rejected actor events increment both the local and process counters and produce one diagnostic. The probe does not wait for a posted callback, detached fiber, or pending writer's claim release.

## Serving a request

Only an entered serving leaf carries the request ID. The next leaf gets the same ID from the invocation result or the current cancellation event; there is no fallback request. The Pump counts offers and remembers cancellation until a new request is selected. During freshness or delivery a cancellation marks the current entry without interrupting that step; after admission the Pump sends cooperative cancellation and waits for the writer's commit to leave its busy state before serving the next command.

## Reading a writer

The machine that owns the writer interprets its receipt snapshot as admission and busyness. The Pump uses that receipt, not a later snapshot, unless the writer stops before delivering the receipt; only then does it consult the last admitted ID. Waiting for idle ends when the writer stops. `peekWith` selects from a locally served writer without hydrating, claiming, joining an outstanding command, or giving its snapshot to the caller.

An idle Pump with an empty queue and no live writer is quiescent. An errored writer may have become invisible to that probe before its claim release; release is witnessed by the bulletin, not by quiescence.

## Activation scopes and captures

| Capture | Where it lives | Who releases it |
| --- | --- | --- |
| Claims capability, activation ID, request and holder sequence | One Mailroom Layer; IDs and holder tokens use the existing `epoch:counter` spelling and the same sequence interleaves their allocation. `ask`, `tell`, and `observe` allocate at construction; `post` allocates on execution. | The closing activation fences its epoch, then releases only that epoch's leftover claims after every Pump and the root Scope have closed. |
| Family drains, quiescence probes, ingress closers | Three separate activation registries; registration is append-only for this activation. | The activation actor invokes every family drain. The Layer finalizer joins ingress closers before fencing. Quiescence reads probes synchronously and does not join any fibers. |
| In-flight submissions | Activation-wide count; a submission includes all of its delivery attempts. | An acquire/release pair decrements on every Exit, including cancellation. |
| Activation actor | Independent lifetime Scope; the original process fence is set before the actor receives `FENCE`. | The background finisher closes this scope after drain (even if the close waiter returned earlier). |
| Posted work and detached fibers | Activation root Scope, not the submitting caller's Scope. Only a post is registered for the callback join. | A posted fiber's exit observer removes that fiber only. After draining, close waits on a snapshot of the posted fibers, then closes the root Scope. |
| Server lease | `afterDrain`, a separate activation Scope. | The background finisher ensures this scope closes after closing the root and releasing any leftover claims. It does not close when the closer times out. |
| Dead-letter count and inspection | Counter local to the activation plus the shared native `inspect@1` entry. Its `settled` map stores a synchronous quiescence thunk per activation ID. | The background finisher removes only its own probe. It does not reset the shared count or drop other epochs' probes. |

## Family and Pump ownership

The family builder captures its hydration services and family protocol once. It owns one local keyed permit table and one active handle table, neither shared with a previous or subsequent activation. A permit covers the lookup, the join on a stopping Pump if necessary, and registration of its successor. A stand-down signal does not give the actor's authority to the next registration.

Each Pump handle owns its claim key and holder token, captured Promise runner for handover, aggregate reference, startup failure, stop Deferred, and two Scopes. Its own Scope belongs to the activation root. The nested resource Scope owns the aggregate and the dead-letter and end-monitor fibers. Hydration may finish after admission has closed or the holder changed: publication requires **both** an open activation and the same authoritative holder. The dead-letter monitor observes and counts actor rejections; the end monitor enqueues `END`, which takes precedence at idle, not during a running command.

A holder's handover thunk either enqueues `STEP_DOWN` and joins that handle's stop Deferred or, if no matching handle exists, releases only its own token. Cancellation of a requesting fiber does not cancel this process-owned Promise. When a Pump normally stops, it closes the resource Scope, releases the claim, announces on the bulletin, and removes the handle only if that handle is still installed. Only then does it signal stop. The root-owned stop watcher closes the Pump's own Scope. If resource closure defects, the stop signal is still ensured, but the sequential release, announcement, and removal can be skipped; the signal alone is not proof of claim release in that case.

## Reply slots are not envelope bodies

A typed reply channel is per command kind. Its answer preserves the command's success, typed failure or cause in the exact `Exit` supplied; envelope and Mailroom failures are separate from that `Exit`. A caller opens an ID's reply slot before submission. The effect actually doing the command's work replies in the same uninterruptible region as its durable write; a delivery receipt merely acknowledges the transition, and the family's accepted-ID projection is the evidence of admission. The producer completes the slot once but does not remove it. Caller cleanup removes it on ask exit, or the post owner removes it on its fiber's exit or immediate refusal. Completion of a forgotten or already answered slot returns false, and forgetting an unfilled slot does not complete it. A caller deadline is not proof of rollback.

The Pump installs one envelope before sending `ENVELOPE`. It owns the body factory, reply probe, and delivery-attempt Deferred only until the attempt settles; the table entry is removed before signaling settlement. The reply slot survives safe retries under the same ID. Unserved entries may requeue up to three times and a pre-admission stop may rehydrate once; the budgets are independent and a stopped writer is never replayed after admission. If the writer stops after admission, a recorded answer can still win; otherwise the caller sees `WriterStopped`. The Pump waits for idle after an answer before serving the next command; the caller waits for the same condition only within its remaining channel budget and keeps its existing answer.

`tell` waits for its FIFO delivery path, not a business answer. After a send attempt, a stopped or rejected receipt still counts as told. `direct` requires a locally served actor and returns false on stop or rejection; it does not claim, hydrate, or enter FIFO. `observe` claims and hydrates if necessary, waits for a live actor rather than an idle actor, then streams snapshots without the acquisition deadline. Local actor lookup can see a still-running actor whose Pump is stopping; a peek requires both a live Pump and active aggregate.

## Posted work and the two close waits

`post` returns a join on the activation-owned fiber, including the callback. Dropping or interrupting that join does not withdraw the work. A refusing activation calls the callback inline after forgetting the slot. For accepted work, the fiber calls it with the answer or failure. If the root interrupts before the callback enters, the interruption path calls it; interruption after entry cannot cause a second call. Entry and completion are distinct: work past the post-drain cap can be interrupted without finishing the callback.

Close first joins ingress closers and fences. A background finisher waits for drain, then separately caps the join on posted fibers before closing the root. The closer's own wait for that finisher is capped at thirty seconds and does not confiscate a claim or lease. The family flush wait is ten seconds and only sends the family yield event when requested; explicit `evict` queues a close without flushing.

## Keyed permits across reload

The local lock registers a user before waiting on a semaphore; release counts down after success, failure, or interruption while waiting. It drops the entry only when the last user exits. The process lock shares native tails and counts under the exact `${family}:${key}` spelling in `permits@1`. Linking a new tail and registering its user are synchronous. A tail waits for its predecessor and for this user's departure, so cancellation of a middle waiter never admits a later waiter ahead of the holder. The last user deletes both entries; the descriptor and native value types are unchanged across reload.

The lock's `size` observes the number of retained keys, not the number of callers. The local count covers its whole instance; the process-lock count covers the caller's family prefix. Its lazy installer reads the own descriptor and recognizes the existing layout `1`, or installs once with `Object.defineProperty`; later module copies do not replace it.

## Hook deadline and fallback

A top-level hook inherits the caller's Effect clock and starts one ten-second budget. A nested hook keeps that absolute deadline. `beforeHookDeadline` outside a hook uses a fresh ten-second cap; within a hook it uses only the remaining time. When no time remains it fails with `HookDeadlinePassed` without starting the work. `pastHookDeadline` recovers only that typed cutoff, warns with the named wait and fallback, and returns the safe outcome rather than renewing the budget.

## Stand-down intent

Only the open activation takes commands. Losing the lease sends `SUSPEND`, which stops new writers and drains the active writer families. `RESUME` while standing down changes the continuation of that drain, not its ownership or invocation. A later `SUSPEND` changes the continuation back to suspended. Once reopened the next command hydrates a writer on demand. A process fence refuses commands immediately, before its `FENCE` receipt; the fenced actor ignores suspend and resume and ends at `drained`.
