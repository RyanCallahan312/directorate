# Correlated filing and refresh commands

## Facades and return channels

`ReviewDoor.report` submits `REPORT` with the Liaison's guarded call and prose; Review admits it into `filing`. Its channel returns Markdown, `ProtocolHold` after any remembered gaps have been committed, or a door or filing error. `ReviewDoor.autoReport` submits `AUTO_REPORT` with the reason and optional abandoning session; Review also admits it into `filing`, without running the Liaison's transition. The Binding retiring an earlier review awaits `undefined` or the failure on its own unattended channel. Deadline filing has no awaiting Binding and does not use that channel. `ReviewBureau.refresh` submits `REFRESH` with its guarded call into `refreshing`, where re-pinning and recapture produce the budget-footed result or a door or refresh error on the refresh channel. The Mailroom correlates each explicit reply with the request ID assigned at submission; admissions and actor adoption are not channel replies.

The three facades use the same command-submission mechanism, not the generic mutation invoke. Controls N4b and N4c independently divert the first busy state of the two filing commands; N4 bypasses refresh's dedicated invoke. The permanent filing test also asserts the gate failure, then checks that the successful Markdown agrees with the published report and the stored assessment.

## Deadline and caller latches

Only an absent request ID selects `deadlineLatch`. The bureau creates it outside the cancellation registry, so a request cancellation cannot trip it; there is no caller to cancel that filing. For a present ID, `latchOf` looks up that exact request. A missing entry means the caller is gone before the worker took it; it returns `None`, never a fallback to `deadlineLatch`. A worker holding a registered latch can stop interruptible staging on caller loss but cannot interrupt a started commit or its reply.

The exact absent-ID rule is visible in the lookup and its use by the workers: an absent request itself still cancels, while an armed deadline request proceeds. The existing deadline test asserts filing at grace without a caller; the refresh test interrupts held Git staging and verifies that neither refresh count nor fingerprint changes before the next successful request. The paired Review protocol admission independently distinguishes caller cancellation before commit from writer Scope closure during an admitted transaction.
