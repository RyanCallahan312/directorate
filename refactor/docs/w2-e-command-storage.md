# Ship command and storage contracts

## Command outcomes

Command parsing names an action; it does not authorize that action. Only exact `status`, `pause`, `resume`, and `stop` are verbs after trimming and lowercasing. `forget` accepts missing or malformed arguments as a `Forget` command with no ID, so the command can refuse it rather than start a new ship. One whitespace-separated ID keeps its spelling; clearing requires the exact pending ID and never cancels OpenCode input. A leading `--recheck` flag names a refusal rather than a review to resume. All other text, including empty text, is carried unchanged into a new Ship request.

`status` reports without acting. `pause` requires active work; `resume` requires a paused ship and may ask the user to restart with attachments. `stop` clears only when no queued input still needs attention. These decisions live in command routing, not in the parser. Status gives a pending-input warning priority over paused recovery instructions and distinguishes a host outcome before delivery from a failure attributed to the ship.

The command module owns the three refusal classes and their union. `ShipStatus` serves status or reports that no continuation was sent; `ShipElsewhere` rejects a Directorate agent or an incompatible location or server; `ShipCommandRefused` explains a disallowed command or input. The machine imports that same schema directly from the command module.

## Stored Ship and attach intent

OpenCode plugin storage shares `ship:<sessionID>` and `ship-attach:<sessionID>` across locations. A strict load returns a valid record even when it belongs to another location and marks it unowned. Missing and malformed are distinct to load; peek, scan and intent reads skip malformed values. Scan reads one page, keeps valid foreign entries, and returns the host cursor. Location ownership is independent of boot; the server gate is evaluated separately from decoding and ownership.

An attach intent contains only the seal ID. The guarded writer records it before asking Review to stamp, so repair after a reload can ask again. A successful link stores any new chain before removing the intent in the same permit turn. Giving up the record removes the intent before removing the ship. The read capability exposes no raw mutation port.

## Write permit and receipt

`e340b60` moved physical mutation into the activation-scoped writer. All mutation still takes the same process-wide `ship` permit keyed by session, including removal and render. The detached step keeps its permit and registered completion until it exits; the job only waits ten seconds. `StorageUnanswered` means the result is unknown, not that the operation failed or was cancelled. The next job reads storage. The outstanding-write join gates claim and lease release even if the close wait already returned.

Progress preserves the rendered bit for the same plan; render reloads the current record under the permit and applies only to a still-running matching plan. A missing/deleted record stays absent, a newer progress write is kept, and an unnecessary render does not write. An already-started render can land before deletion, not after. The render receipt says whether the plan is rendered, not whether replacement reached the caller.

Only successful physical ship-record writes mint a new `WriteNumber`, after the set. Progress (including a linked record) and render share one sequence per activation; a no-op render and intent-only writes and removals do not advance it. Adoption compares receipts, not load order or age of a record.
