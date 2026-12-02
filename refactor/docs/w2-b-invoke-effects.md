# Review invoke effects

## Invoke ownership and dependencies

The Review machine registers the invoked actors directly from their owning modules, using the single inputs and outputs in `protocol.ts`. `logic.ts` retains the same-key reconciliation invoke, not the separate foreign recovery producer. The Review desk serves machine actions outside the snapshot. The capture and transaction invokes use `ReviewJobs.take(requestId)`; they do not run the caller's business operation themselves except by executing the returned job. Filing, refresh, missed-run settlement, probe and wake remain separate invokes; the inner door lets the busy writer commit its own seal without asking itself.

An empty capture job returns `cancelled` at the Effect clock with neither seal nor version and never reads Records. An empty transaction job returns `cancelled` with no seal through `adopted`, which attempts `Records.version(input.id)` and returns no version on typed read failure. A present job supplies its own outcome, seal, version and clock sample; neither invoke substitutes a store read for it.

Freshening samples the Effect clock, preserving a fractional millisecond. It skips the Records read without a held version. With a held version it compares all three stamps by value, not object identity. A typed stat failure is not evidence of change; a successful all-null version is evidence of absence and can differ from the held version. Restore loads the seal by key, then samples the current version through `adopted`. A missing or damaged seal fails the invoke rather than producing an empty or unchanged seal; a typed failure of the second read still returns the loaded seal, without a version. Restore rereads an out-of-band repair; it does not itself repair or promise an atomic seal/version pair.

## Closing and replay

After publication and the filing reply, the closing invoke uses `ReportPublication` to read report text, then delegates to Report. Report attempts session cleanup through `SessionMarkers.close` before dispatching the notice: unattended uses `SessionRouting.notify`; a Liaison filing delegates only when the stored recovery and current owner agree. The recovered branch uses Host to find the owner's parent at the same full location, provided the parent is neither archived nor reverted. It uses Digest for the retained recovered notice ID and sends without resuming. The invoke then attempts `ReportPublication.epilogueDone`.

The old “not tried again” was not a durable guarantee. A handled cleanup or delivery failure is logged and permits acknowledgement, but interruption before acknowledgement leaves the owed marker. Failed acknowledgement can also leave it. Even without that marker, a reported writer can enter closing again on a later read or reload. The epilogue can **attempt** delivery again with the same raw message ID; only the receiving host can deduplicate it. Replay does not guarantee delivery after a failure, and this invoke does not reopen the seal.

## Settings reply

Without a held seal the invoke returns no line and does not freeze or load settings. Otherwise only `SettingsStore.load(seal.repo)` supplies the effective settings for the requested line. A successful empty description freezes known absence; a typed load failure serves `unreadable: …` and leaves the load retriable. The machine sends that outcome to all pending request IDs, including the last to arrive before completion, and clears the pending batch. The reply channel distinguishes a successfully served empty line from an unserved request.
