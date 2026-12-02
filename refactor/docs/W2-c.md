# Binding

## Admission and publication

One activation registers one Binding family. Its Pump owns `binding:<session>`; START receives the exact last-admitted request ID before any validation, but admission is not an answer. Validation checks the recheck before looking at active custody. A replacement or any resume reserves the v1 intent before asking Review to capture or mutate. On an uncertain typed failure, Binding reads the proposed seal from Records, checking owner and (on resume) the inclusive invocation-start timestamp. It never resends. Only an actual commit or the authoritative read goes on to retire the prior review. Retirement rereads and requires an unreported prior still owned by this session; if filing fails, the intent remains and no marker or Ship link follows from that attempt.

The tool input schema owns decoding; Binding carries the supplied START request unchanged through open and publication. The machine schemas still describe and check the same strict shapes independently of that in-memory transfer.

The marker attempt precedes Ship, and both the Ship success and failure paths lead to finish. Ship notification **waits**: the real held-kickoff witness observes that the intent is still on disk while Ship is blocked. The stored kickoff link can exist with an unusable UUID and is still a call; a live kickoff requires a valid UUID. A failed marker retains or creates a repair intent and records no new link. A crash before that downgrade can leave a replayable link. No filesystem transaction spans both reviews, the marker, and Ship.

Witnesses: `Binding publishes a resumed review with a carried optional key that raw seal input rejects`, `Binding protocol: success`, `Binding protocol: stop after publication`, the L3 control, and `recovered kickoffs pass the exact Ship id and scope and await Ship before clearing the intent`.

## Request latches and replies

`BindingCancellationLatches` owns a lazy per-request Deferred table in the one Binding activation. A preflight, capture borrow, or matching cancel can first allocate it. A normal finish and the validate/reserve/open/retire error paths remove it, independently of whether a caller is still waiting. A direct YIELD or Scope close can skip those action paths. The Mailroom's START channel owns its own waiter table and forgets on exit; a late attempt can be dropped. Recovery has no reply waiter and no cancellation latch.

Review capture shares the Deferred but indexes its own job with a separate request ID. That cancellation stops a capture before the commit, not inside it. A cancellation observed after saving the intent clears it before entering Review. Resume instead awaits a Takeover door operation after its Binding preflight; cancelling Binding during that wait is not a veto on a Review write already admitted. A typed failure only attempts to answer its START; an unsuccessful caller exit is not evidence of disk rollback.

Witnesses: L1, `Binding protocol: timeout`, `Binding protocol: caller interrupt`, and `routing: Binding keeps the real pair commit in flight after caller cancellation`.

## Marker authority and handover

The session writer moves custody or hints the session, publishes the process-wide hint, then attempts the bounded host marker write. Only Binding serializes marker mutations across activations. On a move it compare-drops a former owner's hint and sends that owner's Binding a compare-clear notice with the exact seal ID.

Review's closing epilogue also emits a compare-clear notice, not a wait: `clearMarker` awaits only the Mailroom attaching a detached worker to the activation, not even the notice's enqueue. The worker waits for the teller to be installed, then runs `tell` under its own 120-second Mailroom tool deadline, separate from the teller wait. `tell` submits to the Pump and can wait for claim, hydration, FIFO and the recipient's event transition (which appends the clear), not for a reply or for the clear batch to finish. Neither Review nor the notifying Binding joins the worker. Review can finish while Binding is waiting on that same Review. A no-clearer Review still has its original compare-remove fallback. A stopped notice can be recovered later from a marker known to name a reported review.

`CLEAR_MARKER_IF` appends the supplied ID at the root, where `cancel` is also handled while busy. The clear invoke masks interruption across the whole fixed prefix. For each ID in arrival order it compare-drops the process hint, then compare-removes the host marker with the per-operation timeout, never using the current active Binding's seal. Appending or switching to `clearing.yielding` does not restart the invoke. Success consumes only that prefix; unexpected error drops the queue. A yielding completion releases without another batch even if a tail arrived. The host-operation timeout and the Pump's wait for flush are separate 10-second boundaries.

Witnesses: B1, L5, L5b, the existing Binding routing fixture, and the G5 direct-wait and joined-detach negatives.

## Intent storage and recovery

`bindingIntents` uses `<StateRoot>/.bindings/<encodeURIComponent(session)>.json`. The unchanged v1 codec permits independent kind and link literals, optional strings and field omission. Read/parse failure is no intent. Boot enumerates session keys from the `.json` filenames; a directory read failure (including a missing directory) yields an empty list, so boot has no intent work. That fallback does not catch a defect from malformed percent escapes in a filename. Writes use a mode-0700 directory and a private temp sibling (0600), then rename; clear is best-effort.

Boot classifies a located intent by its exact host directory/workspace key. It only uses Review's host-directory or repo-root rule for an unlocated legacy intent; no qualifying record means skip. On-demand hydration reads the actor key without a Location check. When no intent is readable, recover uses a bounded host marker read, hints an open review this session owns, compare-drops a known reported hint and queues a compare-clear for a known reported marker.

Missing or foreign takeover custody discards that intent. An uncommitted non-takeover proposal is never recaptured; its directory can be removed only when no pair journal exists. An unreported prior review whose custody moved instead retains the bytes and puts Binding in conflict without preventing a new START. An authoritative committed proposal continues at retirement, without a new START reply; recovered takeover has no live previous-owner notice.

Witnesses: A3, B1, the both-direction wire tests, and `recovery clears a lost takeover, but retains an intent when unreported prior custody moved`.

## Ship link authority

`ShipIdSchema` decodes only UUIDs; the v1 intent's raw `ship` remains an optional permissive string. `shipped` rebuilds the field; Review `shipStamp` owns first-writer-wins and the door admission. The only production `withShip` call remains `shipped`. Binding passes candidates to Ship and cannot stamp a seal itself.
