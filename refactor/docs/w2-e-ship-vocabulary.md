# Ship donor preparation

## Reply ownership

The job's `kind` names its caller, not permission to write. Commands and new-seal notifications enter the Office FIFO with tool budgets; command failures are typed, while seal notification failures are logged before acknowledging the job. Hook and tap jobs use the hook budget, and warn before acknowledging handled failure. A model request that leaves a verdict waits on the render channel for no replacement, not on a command reply. Reconciliation and other internal jobs have no waiter. A job carries the original trigger, optional request and log label. An interrupted job makes no reply attempt, leaving writer-stop reporting to the Office. The reply is separate from the Mailroom's admission receipt.

## Host callbacks and handover

`TriggerFields` supplies the same payload to the event and the inbox job. `Enqueued` records an exact message ID and its input kind; it is not evidence of delivery. `Settled` separately carries the host's settlement and delivery result for the exact message. `Terminal` carries the host's execution-outcome time and a reason on failure, and does not establish which input was delivered. Idle supplies observations keyed by session, with the Clock instant observed for that batch. Reconcile carries any known failure while recovering missed or previous-boot evidence; a retained attach intent goes to repair first. The bidirectional wire cases exercise finite epochs in the settled, terminal, and idle payloads. The 36-leaf Ship routing checks cover `progress` and `context` independently; see the [routing admission](../admissions/routing.md).

## Command inquiry and sealing

The command trigger separates the parsed command from whether the retained invocation has attachments. Work on an exact queued input is an inquiry before the original command acts: completing inquiry is not completing the command, and forgetting the invocation does not cancel host input. A new seal's event supplies the kickoff ship and scope, or identifies the previous seal with `recheckOf`. These facts link a seal to a run; they are not a prompt acceptance receipt.

## Deletion priority

A session deletion is appended normally. At rest, yield wins; otherwise deletion is selected ahead of render verdicts, ordinary queued work, and reconciliation. The preemptible parent may abandon a job in flight, including attaching, attributing and proving, whose guarded storage writes may already be running. The committing, dropping, linking, and submitting states keep their turn. A superseded command gets a typed refusal; hooks and seal events acknowledge with `true`. The deleting writer clears the attach intent before the Ship record under the same process permit. P7 separately observes the pure abandoning-to-restore edge and the live superseded reply and record removal; D10 catches deletion overtaking a held render write. Neither admission nor the deletion reply bypasses an outstanding write.

## Render verdict custody

The model-request region checks for promotion and provenance. A hidden promoted marker yields `Unqueue` (stop and clear the queued-input record); missing provenance or supersession yields `Pause` (stop with a reason, not proof the input is gone). An unrendered prior-boot plan that cannot be reproduced under current evidence yields `Unplan`; a concurrently rendered plan is not cleared. A valid promoted plan can still replace the marker while a submission is in flight; only a verdict is discarded and answered without replacement during submission. Otherwise `ruled` puts a verdict and the exact plan and waiter IDs in `progress`'s work queue. Only progress commits these state changes; the render region writes the render bit only, and cannot prove execution. Progress checks the stored plan ID again before applying a verdict.

## Decision, commit, and reply

`Write` proposes durable state without sending a continuation. A manual advance that concludes or pauses can return the status text after commit. `Submit` hands the writer the exact message ID, pre-send intent, admitted record, and text; the writer commits intent before calling the host and answers before handing back the last successful write. `Fault` represents a defect in an advance configured to pause after consuming a turn; the machine can pause an active ship rather than leave the consumed turn without a successor. Manual resume does not apply that defect-to-pause decision. `None` is a non-optional decision, not a success of its own: the no-work and already-answered failure paths do not send a second answer. No decision is a write receipt or a new actor state.

The [live protocol cuts](../admissions/protocol.md) distinguish a returned write, a caller reply and adoption, including timeout, a dropped reply after stop, and an ordinary typed refusal after fresh hydration. They are not a test of every reason to choose `Write`, `Submit`, `Fault` or `None`.

## Advance or start

Advance reads from the consumed ship, with a manual-resume flag and a separate defect-disposition flag; it does not allocate a new run. Start carries the original request and attachment presence, allocates a fresh Ship ID, and proposes a kickoff using the activation's boot, location and PID. The body retained by request supplies attachments at admission; the stored ship never retains the invocation.
