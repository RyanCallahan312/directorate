# Review recovery

## Recovery eligibility and probe

The watch schedules a probe for a standalone, unreported, unhalted Liaison review created strictly before load. The probe reads the live activation's `EpochMillis` load sample without rounding; the watch uses its own snapshot sample. `stalledOwner` requires the owner session to be in the same host location (directory and workspace), still assigned to the Liaison, not archived and not reverted. Its turn must be orphaned or successfully idle at or after the seal's creation.

The probe writes nothing. It returns true only if that stalled session still records this seal's marker. One 10-second timeout covers the probe, including the marker read. A timeout returns false: the actor does not wake the owner on this pass, and its watch can look again. Probe failures use the existing recovery warning and also return false.

## Recovery inner door

`InnerDoor` is one ambient reference, re-exported unchanged from `logic.ts`. `behindInnerDoor(id, body)` holds exactly that ID during `body`. An admitted mutation on that key stages and commits inline instead of asking the Review actor that is already running the invocation. The hand-back is the last committed seal and version passed to `adopt` during that invocation, or no result if nothing was passed. Outside the invocation the default holds no key. Wake passes the actor input ID as both the held and mutation key; this does not grant inline admission for any other ID.

## Protected wake

The `waking` invocation routes the transition through the `RecoveryWake` writer, which is uninterruptible once loaded. It rechecks the loaded seal, owner identity and stall before reading history. The stall check and history read each get a separate 10-second budget; an unanswered read ends this wake without submission rather than keeping the writer alive through closing. If history shows an applicable interruption, the transition halts the review instead of sending. Otherwise it follows the prior-intent and admission rules below. The invocation hands its inner-door commit back for adoption and logs failures at the existing recovery warning boundary.

## Prior wake and acknowledgement

A prior intent belongs to the current owner only if its session ID matches. An admitted wake is not replaced while its synthetic ID is absent from history (it may still be queued), or if its admission was recorded at or after this activation's live load sample. A delivered admission from before load does not itself prevent a new wake with a fresh ID.

A prior intent without recorded admission is uncertain and is never submitted again. If history contains a synthetic message with that same ID, the wake records the acknowledgement against the same intent; a matching ID on a non-synthetic message is not enough. If there is no acknowledgement, the intent stays uncertain. The review can still progress through an explicit resume or deadline filing.

## Wake checkpoint and admission wait

The writer saves the new intent and its message ID at `review.checkpoint` before it constructs or submits the host's queued synthetic request. It waits up to 20 seconds for admission by joining the activation-owned submission fiber. If acknowledged in time, the writer records admission. If the wait expires, the persisted intent remains uncertain: the timeout ends the wait, not the host submission, so the host can still admit it later. The recovery protocol does not retry that uncertain intent.

## Verification record

The wake/probe contrast held 10,000 invocations and six timing edges byte-identical across old and new production actor logic, using deterministic service endpoints, Effect's virtual clock, and the real actor host and inner-door callbacks. The timing cases include a wake admitted one millisecond after its 20-second wait expired, and a stall check followed by a separately bounded history read. The trace compares outcomes, ordered service calls, checkpoint and adoption data, warning values and span names, not source-frame locations. Trace payload SHA-256: `45eeb8b0b4309c5b6c7a20ac8ad2e877d2494efec2ad90bae798e2b347dfa0a4`.

The original test assertions still guard the relocated [P2b and L4 controls](../../packages/opencode-directorate/test/controls/catalog/review-bureau.ts). The focused control run passed its clean baseline and caught both mutants: P2b submitted an uncertain intent again, and L4 kept the writer from closing at the 10-second history bound. The [recovery property](../audit/W2-b.md#properties) describes their broader actor and storage contract.
