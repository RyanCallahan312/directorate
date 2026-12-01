# Review lifecycle and custody boundaries

## Capture reservations and the first pair

Capture orchestration resolves the target and reserves the window and ID and samples the custody inputs once for a fresh seal. A request can supply its reserved ID. The target's ends are resolved for each capture attempt; if the artifact changes during capture, retry the attempt without minting a new ID or budget. The plan carries an attempt effect and its ID, not a published seal. Review's capturing actor commits the seal and ledger and answers after that first pair. The capture workflow orchestrates these rules; the Seal slice owns the artifact capture.

## Refresh and recheck evidence

Refresh refuses an unconditionally second generation. With no movement before capture, or if the captured bytes match the original seal again, it keeps the original seal and ledger rather than writing a new revision. Changed content is re-pinned; surviving regions carry marks; entries with moved data reopen. A refuted entry reopens only for a changed dependency. The door owns the commit and answer.

A recheck opens a different, unpanelled review of a reported seal and never writes the prior seal. A worktree recheck keeps its prior base while recording current head; a pinned target re-resolves both ends. Only read marks are carried. Verified findings and unresolved leads are newly numbered; leads reopen, as do verified findings whose anchors or evidence moved or whose installed evidence has to be read from disk or is gone. Nothing from the prior ledger is rewritten as a new note; its unanswered notes and auditor questions are returned together.

## Custody, wake intent, and admission

Custody's optional `host` is the persisted OpenCode directory for boot adoption, not a Location object. An absent owner session is allowed; initial custody uses the Liaison unless given another owner. The stored `pid` records the OS process, not the activation epoch; it does not veto standalone recovery by a later boot. Host locality and the writer claim are separate checks. Resume clears halt and records the owner, session, PID and resume time. On a changed owner, the prior session is added to the ordered, deduplicated list used by `records/export-copy.ts`. A missed interruption in session history counts only after the recorded resume cut. Unattended filing abandons an old review only for its current owner.

The actor will not wake a deliberately halted review. Before a recovery wake reaches the host, it commits the new intent and its stable message ID; after a positive admission it saves that exact ID with the admission time. An uncertain intent **is not resent**; only host evidence of that same admission can settle it. Missing admission time does not compare later than a finite clock sample. `admittedAtOrAfter` replaces the old numeric sentinel at the producer boundary.

## Ordered ship stamp

Ship asks through the Review door. The first ship ID stored wins; a repeat or a different contender receives the existing ID, never a replacement. This is an ordered, authoritative answer from Review, not a Ship write or an unordered read. It is legal on a reported seal and does not introduce a Review-to-Ship ask.
