# Seal and session boundaries

## Closure ownership before the split

| Capture | Scope and readers | Cleanup and reload |
| --- | --- | --- |
| `sessionsBase.host` | One host for this activation. Routing reads session information and sends notices or interrupts. Markers access the same host instruction entry. | Host owns session records and marker persistence. Binding serializes marker writes per session; an older seal's release does not clear a different seal's marker. |
| `sessionsBase.store` | One Records service for this activation. Routing reads candidate seals; the door loads the seal and supplies the ledger effect, checkpoint, and commit. | Records owns storage and its recovery journal. No new directory, transaction scope, or cleanup is owned by a port projection. |
| `sessionsBase.catalog` | One ToolCatalog for this activation. The door reads it on admission, not enqueue, and only for a ToolCall. | The application owns its lifetime. No release action belongs to the door. |
| `sessionsBase.claims` | Routing reaches the process-wide parent and seal hints in the existing Claims service. | A conditional drop cannot remove a newer hint. Parent and seal hints are reused across activations, and boot repairs missing seal hints. Routing owns no local table. |
| Review's live closures | One Review family in the activation. The write door, observation, and origins use that same family; a different port does not start a second family. | The activation drains posted work and actors. Launch lookups consume the existing origin once; observer shutdown ends its own stream, not the family. |
| Output page | One rendered tool response, with independent byte and line counters. | Discard on return; the saved continuation is the body offset in a region, not either counter. A reported seal names the continuation in the response without changing the record. |

## Capture replay

An attempt owns no reviewer claim. It resets the generation's snapshot, signs changed paths and writes eligible snapshot bytes, then constructs the patch and regions. It removes snapshots that came from excluded rename sources before publishing the patch. The closing fingerprint is compared only after that write. Only capture drift is retried, at most twice; any other error is returned unchanged. The last drift contributes the final failure reason.

Temporary scratch files for a comparison of file versions belong to the scoped comparison effect. Generation artifacts belong to Records. A failed first capture can remove its unpublished directory; after a pair commit begins, Records owns recovery. A failed refresh does not imply cleanup of every artifact its unreferenced generation wrote.

## Door admission and commit

Admission of a tool call handles a reported seal first, then an owner-only restriction, then lockdown. Attendance hints an open participant, but it is not an admission check. Reported takeover may run without writing, quiet writers skip, and a Ship link may still write.

Loading and admission precede a transition. Its ledger read is lazy, and write admission enables checkpoints. Read admission runs the body but disables both checkpoints and the final write; skip admission does not call the body. A write-admitted empty revision still asks Records for the version. The Review provider owns cancellation and replies; the Seal steps do not move that authority or register a new request.

## Baseline capture retry evidence

The fixed `test/seal-fixes.test.ts` capture retry schedules ran against `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`) in a scratch archive with the lane's installed runtime. The driver used `settled`, the old name. Run `bun run --cwd packages/opencode-directorate test:file --test-name-pattern 'capture retries' test/seal-fixes.test.ts`.

| Witness | Unchanged baseline | Single-site mutation and caught assertion |
| --- | --- | --- |
| `capture retries: the final failure carries the last attempt's reason` | Three attempts. The original count guard passed; the strengthened baseline driver gave each attempt a different reason and matched the third. | `times: 2` → `times: 1` was caught at `2 !== 3`. Replacing the attempt number with `1` only in the final failure text was caught by the strengthened driver's exact third-attempt message check. |
| `capture retries stop on the first non-drift failure and preserve that exact error` | Drift on attempt 1, terminal error on attempt 2. The result contains the original error object and the count is 2. | `while: isCaptureDrift` → `while: () => true` was caught at `3 !== 2`. |

## Baseline freshness deadline evidence

The fixed `freshness stays pending before 20 seconds and reports its exact timeout at the deadline` schedule ran in the same `sem-base` archive. Run `bun run --cwd packages/opencode-directorate test:file --test-name-pattern 'freshness stays pending' test/review-targets.test.ts`. A Worktree fingerprint that never answers leaves the check pending after 19,999 ms; at 20,000 ms the result is `FreshnessUnchecked` with `freshness check timed out after 20s`. A one-site change from `duration: timeoutMs` to `duration: timeoutMs - 1` was caught by the pending assertion one millisecond before the deadline.
