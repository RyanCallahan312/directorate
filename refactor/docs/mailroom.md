# Mailroom ownership and protocol

## Activation scopes and captures

| Capture | Where it lives | Who releases it |
| --- | --- | --- |
| Claims capability, activation ID, request and holder sequence | One Mailroom Layer; the same sequence interleaves holder and request allocation. `ask`, `tell`, and `observe` allocate at construction; `post` allocates on execution. | The closing activation fences its epoch, then releases only that epoch's leftover claims after every Pump and the root Scope have closed. |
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

A typed reply channel is per command kind. A caller opens an ID's reply slot before submission. The effect actually doing the command's work replies with its `Exit`; a delivery receipt merely acknowledges the transition, and the family's accepted-ID projection is the evidence of admission. The producer completes the slot once but does not remove it. Caller cleanup removes it on ask exit, or the post owner removes it on its fiber's exit or immediate refusal. Completion of a forgotten or already answered slot returns false. A caller deadline is not proof of rollback.

The Pump installs one envelope before sending `ENVELOPE`. It owns the body factory, reply probe, and delivery-attempt Deferred only until the attempt settles; the table entry is removed before signaling settlement. The reply slot survives safe retries under the same ID. Unserved entries may requeue up to three times and a pre-admission stop may rehydrate once; the budgets are independent and a stopped writer is never replayed after admission. If the writer stops after admission, a recorded answer can still win; otherwise the caller sees `WriterStopped`. The Pump waits for idle after an answer before serving the next command; the caller waits for the same condition only within its remaining channel budget and keeps its existing answer.

`tell` waits for its FIFO delivery path, not a business answer. After a send attempt, a stopped or rejected receipt still counts as told. `direct` requires a locally served actor and returns false on stop or rejection; it does not claim, hydrate, or enter FIFO. `observe` claims and hydrates if necessary, waits for a live actor rather than an idle actor, then streams snapshots without the acquisition deadline. Local actor lookup can see a still-running actor whose Pump is stopping; a peek requires both a live Pump and active aggregate.

## Posted work and the two close waits

`post` returns a join on the activation-owned fiber, including the callback. Dropping or interrupting that join does not withdraw the work. A refusing activation calls the callback inline after forgetting the slot. For accepted work, the fiber calls it with the answer or failure. If the root interrupts before the callback enters, the interruption path calls it; interruption after entry cannot cause a second call. Entry and completion are distinct: work past the post-drain cap can be interrupted without finishing the callback.

Close first joins ingress closers and fences. A background finisher waits for drain, then separately caps the join on posted fibers before closing the root. The closer's own wait for that finisher is capped at thirty seconds and does not confiscate a claim or lease. The family flush wait is ten seconds and only sends the family yield event when requested; explicit `evict` queues a close without flushing.

## Keyed permits across reload

The local lock registers a user before waiting on a semaphore; release counts down after success, failure, or interruption while waiting. It drops the entry only when the last user exits. The process lock shares native tails and counts under the exact `${family}:${key}` spelling in `permits@1`. Linking a new tail and registering its user are synchronous. A tail waits for its predecessor and for this user's departure, so cancellation of a middle waiter never admits a later waiter ahead of the holder. The last user deletes both entries; the descriptor and native value types are unchanged across reload.
