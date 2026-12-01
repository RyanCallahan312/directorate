# Ship machine contracts

## Ship regions

Ship has one serial job runner (`live.progress`), an independent model-request renderer (`live.context`), and a timer that only marks reconciliation due (`live.watch`). Job-starting events are admitted through `live`, and one progress inbox takes them in FIFO order except for deletion. A Station gap can mark reconciliation while any job runs; pending work is coalesced until progress rests. Only effects can write or report durable state. A protected write may finish after a caller stops waiting; a deletion can preempt an interruptible wait, but it cannot undo a write already started.

## Admission, reply, and status

- For a direct hook or tap event, successful delivery means the actor admitted the event. `deliver` distinguishes no admission from admission followed by a reply, writer stop, or deadline. Tap absence becomes `ShipEventUnheard` and prompts reconciliation; admission does not certify a write. A model-request reply separately determines whether the marker stays inert or is replaced. Both races keep the reply channel open only for the request’s lifetime.
- Commands other than status go through `office.ask`. The Pump compares the specific request ID with `writerReaders.receipt`; `{ accepted, busy }` is a receipt, not completion. A command’s answer comes from the reply channel, and `AskTimedOut`, caller interruption, and `WriterStopped` are distinct exits. An effect may finish after the channel has forgotten the request.
- Status claims no writer and does not join the command queue. It prefers the stored record, falling back to `peekWith(committedShip)` only if storage did not answer. A confirmed absence on storage does not fall back.
- `handoverOfWriter` wraps the pure `handover` projection. The Office still calls the pure projection; its pending migration passes the live writer to the wrapper at the same leaving-finalizer LIFO point. The held job is eligible only in `loading`; replayable hooks lose old request IDs. A later held job instead leaves reconciliation owed. Handover is not a storage join: the order stays export while live, stop writer, join outstanding writes, release claim, vacate lease.

## Root readers and lifetime

| Field | Readers | Lifetime |
| --- | --- | --- |
| `accepted` | `acceptedRequest` → Pump admission | Latest admitted inbox request; neither render receipt nor job reply |
| `attachPending` | Watch; attach/repair transitions | Actor-wide retry obligation, distinct from durable attach intent and from an active attach invoke |
| `cancelled` | Command and submit routing | Latest cancelled request ID; only a matching command consults it |
| `due` | Resting, reconciliation routing, watch | Coalesced cross-region obligation; consumed at rest |
| `inbox` | Deletion preemption, resting, handover | Mutable FIFO; deletion at the front is a priority rule, not a new insertion order |
| `kinds` | Enqueue/settlement, deletion, handover | Inbox-ID observations across jobs and in-process handover, not a persisted notice table |
| `owned` | Progress routes and watch | Local authority paired with the stored view; an elsewhere ship remains visible for status |
| `renders` | Render parent and idle | Pending model requests in that region across child transitions; not handed over |
| `rulings` | Render region appends; deciding/resting dispose or consume | Cross-region FIFO; not handed over |
| `run` | Command, repair, terminal, proof, render and restore routing | Immutable boot, process and location of this writer |
| `sessionID` | Job labels and invoke inputs in both regions | Immutable actor key |
| `ship` | Progress, watch and `committedShip` | Most recent authoritative load or adopted write, not a new write |
| `version` | Committed completions in progress and render | Strictly increasing watermark; authoritative loading does not mint or reset it |
| `work` | Progress routes, invokes and actions; `heldJobOf` and handover | `Idle` at restore, `Held` from dequeue, and `CheckedCommand` after loading the command's agent evidence. That evidence survives inquiry and its write, but never survives restore. |
| `yielding` | Resting | Monotone for the writer life; current job finishes, then yield wins over deletion |

The load's clock sample is not root data. Command inquiry, old-boot terminal recovery and ordinary reconciliation receive it as read evidence; live terminal attribution still uses the callback's own timestamp, not the clock sample.

## Re-entrant renders

The `submitting` state tags an active submission independently of `busy`; other busy work cannot suppress a render verdict. The render effect completions run as their own events, so their transitions can inspect the committed snapshot before processing that event. Only the render region handles those completions. While submitting, a render may record the rendered marker but answers other verdicts immediately with no replacement. Otherwise it puts a verdict in `rulings` for progress to write and answer.

## Invoke completions

`InvokeInputs` and `InvokeOutputs` key the schemas by the unchanged registration names. An echo is the same invoke input, including request and session identity; it is not stored on the aggregate. “Answered failure” means the effect already owns the reply path, so the receiver must not reply again. An interruption is not an answered failure and never represents a numbered write.

| Invoke | Success contract and reply ownership |
| --- | --- |
| `load` | `Option<loaded record>`; outer `None` is answered failure; absent record/session/attach fields are successful absence. |
| `dropped` | `void`; the effect answers; either completion path raises `GONE`, which does not certify deletion from disk. |
| `inquired` | Echo + `Option<boolean>`; unreadable history is `Some(false)`; `None` is answered failure. |
| `confirmed` | Echo + `Option<{ seen, superseded }>`; present `superseded: undefined` means no superseding reason; `None` is answered failure. |
| `classified` | Echo + `Option<InboxKind \| undefined>`; `Some(undefined)` means input not found; `None` is answered failure. |
| `checkpointed` | Echo + `Option<boolean>`; `None` is answered failure. |
| `probed` | Echo + `Option<host session>`; present `settledAt: undefined` means no known settle instant; `None` is answered failure. |
| `attribution` | Echo + `Option<{ proof, written }>`; present `written: undefined` means no preliminary write was requested; `None` is answered failure. |
| `recovery` | The same proof result with its own exact echo; the proof is for a prior writer. |
| `blocked` | Echo + `Option<Hold \| undefined>`; `Some(undefined)` means no blocker; `None` is answered failure. |
| `decided` | Echo + direct `Write/Submit/Fault/None`; errors already answered map to the `None` variant, not `Option.none()`. |
| `submitted` | `Option<Committed>`; the effect answers before completion even when no Ship write landed; `Some` is the last successful numbered write. |
| `attached` | `{ input, failure }`; `undefined` means the stamp named this ship. This invoke does not write the Ship record. |
| `repaired` | Echo + `Option<Option<ShipId \| undefined>>`; outer `None` is answered, unresolved failure; inner `None` is missing seal; inner `Some(undefined)` remains admissible, though the pinned producer does not emit it. |
| `linked` | `Option<Committed>`; a job is answered even when no write landed or linking failed; `ReviewUnlinked` can accompany a committed pause. |
| `committed` | `Option<Committed>`; a failed write is answered; `Some` with `answer=false` continues command inquiry without an answer. |
| `promoted` | Echo + `Option<plan evidence \| undefined>`; outer `None` already answered the render, while `Some(undefined)` still needs the inert reply. |
| `replanned` | Echo + `Option<boolean>`; `None` already answered the render. |
| `renderCommitted` | `Option<Committed>`; `None` also covers a separately answered no-op or stale plan, not just failure. The receiver only adopts. |

All five registered actions complete with `void`: `abort` asks the desk to deliver an unexpected-failure exit; `done` asks it to deliver success for an unwritten job; `refuse` sends the command’s typed refusal; `supersede` applies the deletion-specific answer for the held job; `unrendered` replies with an inert marker. Channel acceptance booleans never become machine outputs. The `self` parameter belongs to the enqueue envelope, not to stored data.

## Progress and reply ownership

An unanswered defect outside effect handling reaches `aborting`; `done` acknowledges work with no write, and `refuse` delivers the typed refusal without starting one. Deletion supersedes the held job only while it is in a preemptible state; an already-started guarded write still owns its completion. At rest, yield wins even over deletion; otherwise deletion takes priority and dismisses the other inbox jobs and render verdicts. Render verdicts precede normal FIFO jobs because the current plan is their predicate and their model requests are still waiting. An empty inbox and verdict queue may consume one due reconciliation.

Every ordinary job reads storage first. The job projection falls back to an internal reconciliation job when there is no held caller to address. If the loading effect already answered failure, it restores without answering again. A command may first inquire about an exact queued input; an inquiry write records observed delivery without finishing the command, so the original command can then act. A matching cancelled command still keeps any such observed write, but starts no command write, removal, or submission. A cancelled observer never cancels the host event it delivered.

`dropped` answers before `GONE`; its failure can still end the actor. Leaving a ship passes its filtered handover to the next writer, which rehydrates from storage rather than restoring an actor snapshot. Hydration seeds the outstanding attach bit, handed-over inbox and kinds, and owed reconciliation. An unfinished attach has first priority within reconciliation and a running Ship is rechecked once more afterwards.

## Terminal and reconciliation evidence

Someone else's input can hand back control or wake a child-dependent turn, but the ship's own exact inbox delivery settles regardless of its status. The primary hook can arrive before stream promotion proof, so an exact marker delivery checks the authoritative checkpoint before it treats the marker as delivered. A completion notice is recorded durably by inbox ID so a missed or reloaded cancellation can still pause the Ship.

When the current writer drove the turn, the terminal callback is attributed to the current input only when it is at or past the delivery or wake boundary. A still-queued input is not attributed by a busy period alone: history must prove promotion and subsequent turn outcomes; until then a failure is recorded as a possible host outcome. After promotion, intervening user input or unseen failure prevents attribution. When a prior writer drove the Ship, its host record and history decide instead. A preliminary confirmation requested by the decision is stored before history is read. Unproven history waits; untraced history or a traced failure pauses, otherwise blockers still decide whether to proceed.

Restore schedules owned, prior-boot running ships promptly except for uncertain admissions, which obtain the ordinary watch interval before history is used to confirm them. Independently owed work and pending attaches can request an earlier pass. The host-session probe precedes recovery proof; relocation wins, and a busy host or a still-in-grace same-boot settlement waits. Confirmation never resends the input history cannot show. A proven success consumes the turn before checking awaited children and recomputing the next step from the current seal and tree. A delivered plan that never rendered did not drive the turn.

## Command eligibility

`status` and a relocated session can be answered before consulting a queued input. Except for exact `forget`, local commands inquire before acting when the Ship still names an undelivered input. A matching cancellation stops only the command's action, not its read or prior inquiry write. Stop cannot remove an undelivered input; forget removes only the exact pending ID requested. Resume requires a paused local Ship with attachments already delivered. New work cannot start while an active ship remains, and a Directorate agent cannot drive another Ship.

## Review stamp and render ownership

A seal can join only as the initial kickoff with its requested scope, or as a qualifying recheck of the current chain tip. Attaching records intent before the interruptible Review stamp request; Ship updates its chain only after the Review identifies that stamp as its own. For an unfinished attach, Review decides again, ordered after outstanding stamp work. An exact stamp appends once, a missing or foreign seal pauses a non-complete Ship, and an unknown stamp retains the retry obligation. Linking stores the selected chain or paused state and removes the attach intent.

A render re-reads the plan and host history. The request's speculative compaction cannot replace the stored checkpoint; even a promoted plan held through reload needs reassessment against the current tree before replacement. Rendering only marks the plan; it does not prove terminal success. The render region may write only that exact plan's render, leaving any pause, unplan or unqueue verdict to progress. Progress applies the verdict only if the stored plan still matches, retaining a plan that rendered while its stale unplan verdict waited. A submission invalidates queued verdicts on the replaced plan and answers their callers without replacement.

## Resting Ship dispositions

A waiting Ship still names undelivered input. An active Ship is executing if its inbox remains, is woken if an observed child notice supplied a wake instant with no inbox, or is parked if it otherwise awaits background results. A paused Ship with pending input does not resend; use exact cancellation or forget before another drive, unlike a pause with nothing pending. The restore choice maps this stored disposition, not a request receipt or an inferred runtime outcome. Submission stores the exact intent before the input is sent, then stores its admission result before answering.
