# Observable differences

No divergence is authorized. A suspected defect is a finding, not permission to change a host result, disk record, or reload contract. Record the baseline reproduction and the affected boundary here before proposing a fix. An accepted difference also needs a regression and explicit approval before it can enter the differential oracle.

| ID | Baseline behavior to characterize | Evidence |
| --- | --- | --- |
| W1a-O1 | Concurrent execution of the same returned ask/tell/observe may reuse the allocated request ID. | [Mailroom](audit/W1-a.md) |
| W1a-O2 | Closing past the post-drain cap can interrupt a callback after entry but before durable completion. | [Mailroom](audit/W1-a.md) |
| W1a-O3 | A defect during aggregate Scope close may complete the stop latch without reaching the subsequent release and announcement. | [Mailroom](audit/W1-a.md) |
| W1a-O4 | After a malformed Ship event, the tap can return while the old writer is still held. Mailroom's quiescence probe can already see an idle Pump and no live aggregate at that point. The claim's stop announcement follows its release; the probe and event receipt are not joins on that release. | `test/tap-shares.test.ts`, the two `malformed host epochs` cases. At `sem-base`, holding the real release before forwarding it let each event receipt return with its original holder; opening that gate removed the claim and produced the stop bulletin without another event. |
| W1-b-OBS-1 | A synchronously throwing handover thunk can behave differently from a rejected Promise. | [Station and Claims](audit/W1-b.md) |
| W1-b-OBS-2 | A change of active tap while the predecessor is replaying may fall between the precedence check and live delivery. | [Station and Claims](audit/W1-b.md) |
| W1-b-OBS-3 | An item buffered during a gap may receive a fresh replay budget if resumed just beyond the window. | [Station and Claims](audit/W1-b.md) |
| W1C-O1 | A new start racing the second host read may share a millisecond with a prior end. | [Host edge](audit/W1-c.md) |
| W1C-O2 | An exit 128 unrelated to a missing object is still treated as absence by the blob reader. | [Host edge](audit/W1-c.md) |
| W1-d/O1–O4 | Grant loss vs normal release, overlap of holders, journal inner-text validation, and filing/retention races. | [Records](audit/W1-d.md#observables) |
| O-W1e-01–06 | Admission precedence, filename and lineage handling, scoped reads, reverted drift, and forced first lines in paged output. | [Seal](audit/W1-e.md#observables) |
| W1-f/O1–O3 | A withdrawn launch does not wake an existing wait; return evidence has precedence; remote and local origin takes are distinct. | [Dispatch](audit/W1-f.md#observables) |
| W1-g-O1–O3 | A stale removal can succeed, only the latest drift hold is retained, and replay does not guarantee delivery. | [Settings, ledger, report](audit/W1-g.md#observables) |
| W2a-O1–O3 | Same-deadline adoption may retain the old drain timer; not every launch retimes linger; quiet start does not disable later timers. | [Review machine](audit/W2-a.md#observables) |
| W2-b | Checkpoint-only write vs live view; observer check/use races; transferable remote ownership; bounded stamp retries; quiet and unarmed lifetimes. | [Review Bureau](audit/W2-b.md#observables) |
| W2-b-KEY | **Confirmed on `sem-base`.** A schema-valid `A/seal.json` embedding B passes `Records.load(A)` and `open(A)`. With a running child and a successful idle turn in host history, A’s reconciliation waits on B’s real actor and completes B’s child, preserving B’s other fields. A stays byte-identical. A competing `directorate_diff` on A proceeds only after B’s change is committed, although `adopt(A)` and a storage read return while B is held. With A’s own ID in the same record, A’s child and tool complete while B is held and B stays byte-identical. | [Two-case admission and baseline routing trace](admissions/reconcile-key.md). This proves a cross-key wait on crafted bytes, not deadlock or an ordinary writer of those bytes. The checked contract compares the public result and both records’ bytes at command entry; it does not require the candidate to retain the baseline’s internal cross-key ask. At `sem-base`: `workflow/review/logic.ts:355–371`, `feature/dispatch/events.ts:235–272`, `workflow/review/bureau.ts:1073–1091`, `records/repository.ts:292–304`. |
| W2C-O01–O06 | Intent vs publication order, permissive v1 intent, asymmetric recovery, link replay, millisecond tie, marker-clear and latch teardown. | [Binding](audit/W2-c.md#observables) |
| W2-d/O1–O2 | Ship can end after a failed drop; after certain partial link failures, rehydration may be needed to retry. | [Ship machine](audit/W2-d.md#observables) |
| W2-e | A delayed read without a write number may install an older view after a newer render write. | [Ship effects](audit/W2-e.md#observables) |
