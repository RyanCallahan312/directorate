# Review filing and refresh workers

## Worker protocol

### Filing result and publication

`filing` selects its transition from the admitted request. A Liaison `REPORT` passes its original `ToolCall` and prose to `issueDirective`; the door still checks authorization and the reported-seal policy. The filing feature checks the protocol gates, freshness and drift, and renders the Directive from the dossier. If a gate holds, the door commits the remembered gaps, then the worker replies with `ProtocolHold`; there is no `report.md` to publish and the review remains open. A successful filing publishes `report.md` with the reported seal and answers with the Markdown. Reading an already reported review returns the previously published report, not a new filing. A door or transition failure is forwarded with its cause intact. Missing manual output means the caller has gone, not an empty successful report.

### Unattended filing and arming

Both Binding retirement and deadline work use the `AutoReport` input and the background writer. `fileUnattended` checks that an abandoning session owns the review, or, when no abandoning session is supplied, that the current time has reached the deadline plus grace. An explicit request answers on the unattended channel: success is `undefined`, failure is the original cause. Autonomous deadline work has no request ID and no caller to cancel or answer. It can start only once the activation is armed; before then the worker returns `cancelled` without filing and the filing remains owed. After arming, a failed deadline filing logs a warning and leaves the review open for a later watch tick. The deadline path does not send a channel reply.

### Refresh capture and answer

`refreshing` passes the admitted call to the guarded door unchanged. `refreshed` re-pins the target and captures it again, with at most three capture attempts against drift. No change to the fingerprint leaves the seal and ledger unchanged; a changed capture clears drift, keeps marks on unchanged regions, reopens entries whose evidence moved, and returns the new pair for a single commit. A subsequent request after a successful re-containment is refused. The refresh channel answers with the Liaison's budget-footed result; it forwards failures unchanged and treats missing output as an interrupted caller, not a success.

### Command lifetime

Both workers pick up only the latch for the admitted request; missing requests or missing latches return the cancelled adoption result without doing door work. The caller can cancel staging (including the transition and refresh capture), not the commit. `reviewJob` owns the uninterruptible commit-and-answer region: the writer commits the revision before the reply, and the actor subsequently adopts only the authoritative result. It does not equate “no new seal” with a write. Each worker forgets its request latch on exit. The actor's invoke producers, input and output schemas, and request acceptance and frame lifetimes do not change.

## Permanent witnesses

| Coverage | Exact witness and assertion |
| --- | --- |
| Filing gates, publication and closure | `review-filing.test.ts`, “directorate_report runs in the review's \`filing\` state: a gate that holds leaves it open, a filing that passes closes it” asserts `ProtocolHold`, an open stored seal, and retry success with Markdown equal to both the published file and the stored assessment's rendering. It then checks `closing` and the saved-report reply. |
| Two explicit filing routes | `review-filing.test.ts`, “directorate_report and an unattended filing are each taken straight into the review's \`filing\` state, never run as a generic door job” asserts the first busy state separately for `REPORT` and `AUTO_REPORT`, the first refusal, and the second command's completed reply and reported seal. N4b and N4c each redirect one command. |
| Autonomous filing | `review-actor.test.ts`, “the budget clock files an overdue review once, past the deadline and its grace period, in its \`filing\` state” checks the seal stays open inside grace and the reported time does not change on later ticks. “a deadline filing that fails once is filed again on the review's next watch tick” expects the warning, checks the failed commit left the review open, and observes a later successful filing. D7 removes the re-arm. |
| Refresh route and refusal | `review-filing.test.ts`, “directorate_refresh runs in the review's \`refreshing\` state and re-pins the moved target once” asserts the invoke's reply, one persisted refresh, and the second call's “already re-contained once” failure. N4 diverts the command to a generic door state. |
| Refresh cancellation and capture | `review-filing.test.ts`, “a refresh its caller cancels before the commit commits nothing, and the review serves the next command” interrupts a held Git read, compares stored refresh count and fingerprint, and verifies later success. `review-refresh.test.ts`, “worktree refresh rebuilds the full diff: removed lines anchor on the base; unchanged regions keep receipts” and “refresh uses the captured generation to reopen dependent findings” check carry and re-opening; “refresh that captures the original fingerprint keeps the same seal and ledger” checks the no-write case. |
| Admission and frame lifetime | `review-actor.test.ts`, “filing and refresh carry only their admitted request as active state input and drop it on exit” checks accepted ID, exact inputs, absence from actor context, and empty inputs after `YIELD`. |

The production change is a local extraction of the two filing reply adapters. Refresh is unchanged apart from removing comments. No actor routing, closure policy, capture retry policy, or wire contract changes.
