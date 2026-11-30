# Observable differences

No divergence is authorized. A suspected defect is a finding, not permission to change a host result, disk record, or reload contract. Record the baseline reproduction and the affected boundary here before proposing a fix. An accepted difference also needs a regression and explicit approval before it can enter the differential oracle.

| ID | Baseline behavior to characterize | Evidence |
| --- | --- | --- |
| W1a-O1 | Concurrent execution of the same returned ask/tell/observe may reuse the allocated request ID. | [Mailroom](audit/W1-a.md) |
| W1a-O2 | Closing past the post-drain cap can interrupt a callback after entry but before durable completion. | [Mailroom](audit/W1-a.md) |
| W1a-O3 | A defect during aggregate Scope close may complete the stop latch without reaching the subsequent release and announcement. | [Mailroom](audit/W1-a.md) |
| W1-b-OBS-1 | A synchronously throwing handover thunk can behave differently from a rejected Promise. | [Station and Claims](audit/W1-b.md) |
| W1-b-OBS-2 | A change of active tap while the predecessor is replaying may fall between the precedence check and live delivery. | [Station and Claims](audit/W1-b.md) |
| W1-b-OBS-3 | An item buffered during a gap may receive a fresh replay budget if resumed just beyond the window. | [Station and Claims](audit/W1-b.md) |
| W1C-O1 | A new start racing the second host read may share a millisecond with a prior end. | [Host edge](audit/W1-c.md) |
| W1C-O2 | An exit 128 unrelated to a missing object is still treated as absence by the blob reader. | [Host edge](audit/W1-c.md) |
