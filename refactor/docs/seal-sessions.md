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

## Session routing order and authority

`SessionRouting` consults process-wide Claims for session → seal and child → parent hints. Binding hints the Liaison, Review and Dispatch hint participating sessions, and Station records the host's parent link. These are not ownership records. A candidate seal must be unreported and name the session as its Liaison or as a dispatched child. `attend` only hints such sessions and returns the same seal even when it writes no hint.

The fallback starts with the session's own seal hint. If stale, it is dropped only if it still names the rejected seal. Then routing reads the session's persisted host marker. If that does not identify a participating seal, routing takes the parent from the parent hint or the host record and checks the parent's seal hint and marker. Takeover does not change the host's parent link. Only `active` can finally scan Records for a dispatched session still unaccounted for after takeover; `hinted` instead bounds each host and store read by the hook's deadline and never scans. Boot adoption restores hints for open home reviews. A successful fallback records a hint for the caller.

The route methods return the host's record, directory, agent (including the fallback for an unnamed permission request), or no value when unavailable. `hintedSeals` enumerates the distinct seal IDs currently hinted in the process; it is not an inventory of persisted seals. On takeover `moveBinding` drops the former owner's hint only for the moved seal, then hints the new owner. On close, release interrupts outstanding children without resuming their turns and conditionally frees only hints naming the closed seal.

## Session marker authority

The host persists the `directorate-seal` instruction entry and exposes it to the model. Routing reads it, but only the session's Binding writes it. `putMarker` reports host failure to Binding, which owns repair. `removeMarkerIf` reads and compares the stored ID before removal; the host has no atomic compare-and-remove. Binding serializes these operations per session across activations, so a close for an older seal cannot erase a newer seal's marker. The Review actor's close asks Binding to remove the marker without waiting behind Binding's work; routing cleanup never removes it directly.

`sessionsBase` still receives the existing Host, Records, ToolCatalog and Claims capabilities from the activation. The extracted marker operations capture only Host; routing takes the marker reader, not either writer. Neither module installs a new process table, starts an actor or owns a finalizer. Review still provides the door, observations, origins, reconciliation and close from one family; notices use the same Host without resuming a turn.

## Review family publication

One activation builds the six ports and records' `ActiveSeal` view over one Review Office. A hydration waits for the same six-port context returned to the application, so a busy Review's inner door uses the same implementation as outside callers. New reviews commit inside their own actor before opening. Live `sealFor` reads the committed seal, hints a participating session, and does not claim the review or wait behind a command. Hook `hinted` checks the local actor before bounded host and disk reads.

The Review Pump owns a posted write and its callback once queued. The caller's deadline cannot take back the write. The callback is run before the shared `afterHandled` / `settled` completion reports the outcome, including a write that never reached its actor.

The longer-lived Bureau arms the unattended filer, captures reviews, returns the Liaison's frozen settings line, adopts home reviews at boot, and marks gaps for recovery. ActiveSeal is records' read-side view. Closing a reported seal releases its routing hints and interrupts outstanding children. It tells Binding to clear the owner's marker without waiting even when Binding is waiting on that Review to retire. Without a registered clearer, the Bureau removes the owner's marker only if it still names the closing seal.

## Capture replay

An attempt owns no reviewer claim. It resets the generation's snapshot, signs changed paths and writes eligible snapshot bytes, then constructs the patch and regions. It removes snapshots that came from excluded rename sources before publishing the patch. The closing fingerprint is compared only after that write. Only capture drift is retried, at most twice; any other error is returned unchanged. The last drift contributes the final failure reason.

Temporary scratch files for a comparison of file versions belong to the scoped comparison effect. Generation artifacts belong to Records. A failed first capture can remove its unpublished directory; after a pair commit begins, Records owns recovery. A failed refresh does not imply cleanup of every artifact its unreferenced generation wrote.

## Door admission and commit

Admission of a tool call handles a reported seal first, then an owner-only restriction, then lockdown. Attendance hints an open participant, but it is not an admission check. The door samples phase at admission, not when the tool started or when its command was offered: a queued tool can reach the door after the deadline. Reported takeover may run without writing, quiet writers skip, and a Ship link may still write.

The admission decision is one of `RunAndCommit` (run the body and save its admitted writes), `RunReadOnly` (run it without saving), and `SkipBody` (do not run it). An admission failure is a typed refusal rather than an outcome.

Loading and admission precede a transition. Its ledger read is lazy, and write admission enables checkpoints. Read admission runs the body but disables both checkpoints and the final write; skip admission does not call the body. A write-admitted empty revision still asks Records for the version. The Review provider owns cancellation and replies; the Seal steps do not move that authority or register a new request.

## Field groups and storage

`SealJson` is flat: each field group contributes its fields, with one alphabetical order across the root and 2-space JSON. Spreading the stored window's fields does not carry its cross-field check; the root reapplies it. Every transition constructs a new Seal through that root schema. The receiving slice composes another owner's transition rather than editing that owner's group.

A Seal is read-only: its fields are readonly, and no transition mutates one. Each group has one rebuild method on Seal (`withContainment`, `withWindow`, `withCustody`, `withProtocol`, `withDispatches`, `withShip`), which builds the new Seal through the constructor so the root's checks hold after it. G4 confines each method to its owning modules; only `withContainment` has two, capture and coverage. Owners call it on a Seal they import only as a type, because `seal/record.ts` imports the owners' group schemas as values.

| Group | Lifetime and write owner |
| --- | --- |
| Containment pins | Seal pins the review identity and repository, selected target, resolved base and post-image, description, question and mode. `lensesOff` records the lenses settings disabled for this review, and `panel` records one configured model per seat. `recheckOf` names the earlier reported seal whose findings are carried and re-decided. A worktree post-image refers to its saved snapshot, not the live worktree; a commit post-image refers to its pinned commit. |
| Captured containment | Seal writes the generation's deletions, file entries, fingerprint, signatures and regions. New review creation begins at generation and refresh count zero with no capture, dispatches or gate holds. Repinning increments both generation and refresh count; coverage changes receipts and dispositions in regions without changing the captured geometry. |
| Window and custody | Review owns the clock and holder transitions. The clock is derived from the seal's budget, creation time and deadline. Ownership state, including takeover and wake bookkeeping, belongs to the custody transitions. |
| Protocol and Directive | Report owns gates, freshness evidence and the filed Directive. |
| Dispatches | Dispatch owns rebuilding the `children` array for launch and settlement; Review provides the write door. |
| Ship link | Review stamps the Ship ID it receives from Ship on a seal without an existing link. Only the linked Ship continues that review, even after it is stopped. |

## Containment equivalence

`50c37bbeabd8aef1c1b86fcbf86140adf09dff11` adds `Containment` without switching production. The temporary driver in `test/seal-units.test.ts` compares the old partial rebuild and the complete group for repinning, captured artifacts, and coverage regions. It uses 10,000 cases with seed `w1-e/containment-v1` and checks record field equality, own-key order, and exact `SealJson` bytes. The production switch reruns the same driver before retirement; the denied-call fixture remains unchanged until the signature is narrowed.

## Baseline capture retry evidence

The fixed `test/seal-fixes.test.ts` capture retry schedules ran against `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`) in a scratch archive with the lane's installed runtime. The driver used `settled`, the old name. Run `bun run --cwd packages/opencode-directorate test:file --test-name-pattern 'capture retries' test/seal-fixes.test.ts`.

| Witness | Unchanged baseline | Single-site mutation and caught assertion |
| --- | --- | --- |
| `capture retries: the final failure carries the last attempt's reason` | Three attempts. The original count guard passed; the strengthened baseline driver gave each attempt a different reason and matched the third. | `times: 2` → `times: 1` was caught at `2 !== 3`. Replacing the attempt number with `1` only in the final failure text was caught by the strengthened driver's exact third-attempt message check. |
| `capture retries stop on the first non-drift failure and preserve that exact error` | Drift on attempt 1, terminal error on attempt 2. The result contains the original error object and the count is 2. | `while: isCaptureDrift` → `while: () => true` was caught at `3 !== 2`. |

## Baseline freshness deadline evidence

The fixed `freshness stays pending before 20 seconds and reports its exact timeout at the deadline` schedule ran in the same `sem-base` archive. Run `bun run --cwd packages/opencode-directorate test:file --test-name-pattern 'freshness stays pending' test/review-targets.test.ts`. A Worktree fingerprint that never answers leaves the check pending after 19,999 ms; at 20,000 ms the result is `FreshnessUnchecked` with `freshness check timed out after 20s`. A one-site change from `duration: timeoutMs` to `duration: timeoutMs - 1` was caught by the pending assertion one millisecond before the deadline.

## Baseline Git transport evidence

Run `bun run --cwd packages/opencode-directorate test:file --test-name-pattern 'transport refuses encoding' test/seal-units.test.ts`. On `sem-base`, the new driver decodes empty Git output into no files, then verifies that even this value cannot be encoded by `RawDiff`. Replacing only `SchemaGetter.forbidden` in `src/seal/diff.ts` with `SchemaGetter.transform(() => "")` failed the same test with `Missing expected exception`.

The existing `raw diff: rename and copy records name both paths; a typechange owns two patch sections` fixture also passed on `sem-base` (`--test-name-pattern 'raw diff: rename' test/seal-units.test.ts`). Changing only `sectionsOf` to count one section for a typechange rejected that otherwise valid fixture with `git listed 3 patch sections but wrote 4`.

## Baseline generation and wire evidence

- `seal race: an edit during capture forces a retry, so the diff and snapshot agree` passed on `sem-base` (`--test-name-pattern 'seal race:' test/review-capture.test.ts`). Changing only the closing comparison from `!== fingerprint` to `=== ""` passed the first attempt through; the sealed snapshot still contained `// edit one` instead of the asserted `edit two`.
- `seal.json: current fixtures decode and re-encode byte for byte` and `seal.json: the root re-applies the Window check, so a deadline before createdAt does not decode` passed on `sem-base` (`--test-name-pattern 'seal.json: current fixtures|seal.json: the root' test/contracts.test.ts`). Removing only root `sortedFields` was caught by the byte comparison (the encoded object started at `baseSha`, not `abandoned`). Separately removing only the root `.check(windowCheck)` was caught by `Missing expected exception` on the reversed window fixture.

## Baseline stage, read and page evidence

These fixed test bodies ran against `sem-base` using `bun run --cwd packages/opencode-directorate test:file --test-name-pattern '<title prefix>' <file>`, with a fresh scratch store for each run:

| Driver | Positive | Single-site negative |
| --- | --- | --- |
| `the reported door skips` in `test/review-targets.test.ts` | A quiet writer leaves the body uncalled; a reported takeover runs, but its checkpoint and final seal never reach storage. An empty Ship revision returns a store version. | Letting the checkpoint callback always call `persist` failed the in-body read (`description: checkpoint`, expected `d`). Separately allowing any revision through the final `commit` returned `description: final` and a version when the test expected `d` and no version. |
| `evidence reports the sealed side` in `test/review-render.test.ts` | A reference to line 3 misses both the one-line sealed image and two-line base. Error text retains `line outside file (1 lines)`. | Only returning the old failure from the `orBase` handler's `NotInSeal` arm changed the error to `2 lines`. |
| `charges UTF-8 bytes` in `test/seal-units.test.ts` | The first 22,000-byte line fits and the second does not. The receipt has `complete: false`, `next: 1`; the reported tool response names `from 2`. | Charging `line.length + 1` produced `complete: true`, `next: 0` and no continuation. |

## Admission equivalence

`11dd2dc9122f57df5c68ea311aae1534c3fc3ab0` keeps the pre-switch policy and the replacement side by side. The driver at `test/seal-units.test.ts` compares all projected admission decisions and typed refusal payloads on 10,000 cases with seed `w1-e/door-admission-v1`. The original W1e-P1 matrix still asserts the same priorities after mapping the decision back to its old string. Changing the switched reported Takeover branch from `RunReadOnly` to `SkipBody` made that matrix fail at `Door Takeover` with `skip !== read`.

## Admission clock witness

Run `bun run --cwd packages/opencode-directorate test:file --test-name-pattern 'queued before lockdown' test/review-targets.test.ts`. On `sem-base` the test used the old `Sessions` tag. It runs the same tool successfully before its deadline, then starts it again behind a write held by a Deferred. `TestClock` reaches the deadline while the second caller is pending; after release, the tool is refused with the exact `Lockdown` payload without entering its body. Replacing only the phase sample in `sessions.ts` from `(yield* budget(seal.window)).phase` to `seal.window.phaseAt(seal.createdAt)` returned `success: 'ran'` instead. The candidate uses the `ReviewDoor` projection of the same writer; the focused run passed there too.

## Quote matching equivalence

`9e2c51e4bff276ef545191608922844f638fa08c` retains the original production matcher. Its temporary comparison runs 10,000 cases with seed `w1-e/quote-v1`, checking snapped anchors and exact typed refusal text. The comparison runs again with the new matcher on the production path before the temporary driver is retired. The exact-lines and nearest-match tests in `test/review-render.test.ts` remain live after retirement.

## Captured content source equivalence

`8305b83616a5828475bc23395f0f5cb8359fe113` compares the original reader and the named sources on 10,000 cases with seed `w1-e/content-source-v1`, checking decoded output and ordered Git and snapshot reads. `6c608ac9e9cf83c7bb93450e001abe19e081fc7b` repeats that comparison through the switched production reader. Bypassing only the candidate's deleted-path guard returned an empty snapshot where the original returned no content. The sparse absence, Git failure, and secret-rename tests remain live; the side-by-side comparison does not.

## Seal read and registration boundaries

The Seal entry exports capture and freshness, repo path codecs, quote and evidence reads, and the six Review and session ports. The read-tool registration uses the registered tool name at the door. Listing, history, grep, and source reads load the seal without a revision; diff and coverage go through admission because they can write coverage receipts. A reported diff may render read-only; its continuation comes from the caller rather than a saved offset.

The byte reader selects the pinned base, pinned head, or saved snapshot; its live dependency fallback is restricted to uncaptured new-side paths. Quote matching turns those chosen lines into an anchor. Evidence validation uses the same reader but keeps the sealed-side error when a reference also fails on the base.
