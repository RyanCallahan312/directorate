# Ship storage and host evidence

## Storage and run ownership

Ship storage keeps one validated record at `ship:<sessionID>`. Ship's transitions propose a new record; its writer commits it. The run identifies the boot, location, and server PID; the lease and Ship claim, not the stored PID alone, protect against another live writer. Restore only drives ships at this location. A prior-boot running ship without pending admission is due for reconciliation; pending admission alone waits for the watch. Reconcile uncertain admission against host evidence; do not resend the input.

## Attach intent and review stamp

Ship saves `ship-attach:<sessionID>` before asking Review to stamp the seal. Only an exact stamp for this ship authorizes a chain append. Recovery joins an exact stamp only if the chain does not already contain the seal.

## Admission and rendering

Save the automatic plan and pending admission with the waiting ship before sending the inert marker. Rendering replaces only the promoted input that matches the plan's ID, origin, and checkpoint when present. A traced input with an unrendered plan or a checkpoint mismatch is recovery evidence, not permission to resend. If the host proves refusal, cancellation, or supersession, discard the queued input; without that proof, dropping the plan does not drop the inbox. A host failure seen while an input was queued is a hint, not that input's outcome.

## Delivery evidence and subagent notices

An active ship can be executing a turn or waiting on background children without an inbox input. The handoff checks that a notice settled at or after the awaited child's latest observed run before recording wake. A notice can wake a turn without acknowledging the ship's own queued input. Only without an inbox does the wake timestamp identify the turn a notice drove. Attribution uses exact input history to establish the origin and stop reattaching files.
