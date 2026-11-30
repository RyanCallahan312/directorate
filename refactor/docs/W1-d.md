# Records ownership and preservation

## Actual scopes and cleanup

| Owner | Captures and lifetime | Cleanup |
| --- | --- | --- |
| Record file access | `FileSystem`, `Path`, resolved `StateRoot`, and the scoped replacer, captured at layer construction; no review lock or per-review mutable state. | Each replacement owns a temporary sibling directory on the target filesystem; its scope closes after rename or failure. Each creation owns its directory until the caller body exits; on failed exit it removes only a directory with neither a canonical seal nor a committed journal. |
| Pair journal | Durable `commit.json` in the review directory; independent of either canonical file and any activation. A caller's serialized Review writer owns sequencing, not the journal or filesystem service. | Apply ledger, apply seal, retire journal. Reads never retire it; a single-file writer, filing writer, or quiesced copy first applies pending journal. A new pair can supersede an old pending journal without applying the old one. |
| Filing | Durable owed marker, report and reported seal are separate ordered writes; report publication is not pair-atomic. | Record discovery sees the marker independently of seal status; Review decides which reported seals to recover. The marker is cleared only when Review acknowledges epilogue completion. |
| Store version | Three per-call stat observations. Missing is a null **stamp**; an existing file with no reported mtime still has its own stamp. | No state or ownership transfer. Comparison establishes equality only; conflicting observations trigger bounded rereads, not a consistency guarantee. |
| Retention sweep | Filesystem and record discovery are layer dependencies. Clock sample, observed claim and subsequent file evidence belong to a single sweep. | Resolve `ActiveSeal` when sweeping to avoid a layer cycle. A claim keeps the directory but an unclaimed observation does not reserve deletion; then only missing or strictly older write evidence permits recursive removal. |
| Export | Staging paths, selected roots, artifact names and deduplicated session IDs belong to one request. Quiescence is a wait against the Review family, not ownership of Review. | The copy finishes before CLI collection or compression starts; completed ZIP is hard-linked out of scoped staging. Staging is reclaimed on success, failure, or interruption; published links survive staging cleanup. |
| Lease acquisition | The caller's parent scope owns a forked acquisition scope, acquiring deduplicated resolved default then selected root. Every joined holding that succeeds registers a release there. | Failure or refusal closes the acquisition scope, releasing earlier roots; successful acquisition is released on parent close. |
| Holding creator | One independent scope and Effect actor per placed root. Root/token are needed across placement, beat and vacate; terminal placement evidence answers the initial opener. Loss listeners and matching-registry identity belong to the creating holding, not a caller activation. | Last release synchronously fences retains and forgets only that holding before sending `RELEASE`; then waits for termination and closes the holding scope. Detected loss forgets and drains listeners. `lost` registrations own their individual unsubscriptions. |
| Native lease registry | Process-lifetime `lease@1` slot, lazily found or installed with `Reflect.set`. `${pid}:${resolvedRoot}` maps to six native thunks: `onLost`, `ready`, `release`, `released`, `retain`, `token`. | No actor, Effect, Scope or class crosses copies. Forget removes one matching entry, not the global slot. Retain and the last-user fence are synchronous and run against the creating copy, independently of asynchronous machine events. Normal release does not complete an already-registered loss subscriber. |
| Lease file | Temporary sibling and final `server.lease` are on the same filesystem. The hard link is the grant; stored `acquiredAt` is not a liveness signal. A heartbeat updates mtime only. | The temporary sibling is scoped. Reclaim and vacate check the incumbent text before removing; an unreported mtime reads as recently refreshed, whereas a missing file is no incumbent. |

## Retention protocol

Start with known directory mtime strictly more than 31 days old. A directory without a readable mtime does not qualify. Sample `ActiveSeal.claimed` after the directory check, before inspecting the canonical records and journal for intervening writes. This is an observation, not a reservation: a writer may appear after the query. Resolve the port at sweep time to avoid depending at construction on a Review provider built from Records; when absent, use the same age rules without a claim check. Every write-evidence file must be missing or have a reported mtime strictly before the cutoff. Unexpected stat errors do not authorize deletion.

## Retention cutoff admission

`records-fixes.test.ts`, **retention keeps write evidence with an unreported mtime or at the exact cutoff**, passed against untouched `sem-base` (`e6e803f`), with only the new test supplied. Two independent one-site mutants of `retention.ts` exited 1 at the named assertions:

| Mutation | Caught by |
| --- | --- |
| File age check `< cutoff` → `<= cutoff` | `equality does not make a write old` |
| Treat `Option.none()` mtime as permitting removal | `unknown mtime does not mean missing file` |

Reproduce with `node --test --test-name-pattern='unreported mtime' packages/opencode-directorate/test/records-fixes.test.ts`. The passing test also checks that earlier known mtime allows removal, with the same directory and otherwise missing evidence.

## Records read admission

`records-journal.test.ts` ran these three new witnesses against untouched `sem-base` (`e6e803f`), then ran each check against a separate one-site mutation of the base repository:

| Witness | Mutant | Expected failure |
| --- | --- | --- |
| `load and open keep a stored seal's embedded identity rather than the directory identity` | Filter the already-decoded seal with `seal.id === id` in `load`. | Typed `SealNotFound` at key A, although A stores a valid seal B. |
| `version distinguishes a missing file, unreported mtime and other stat failures` | Return null rather than a `FileStamp` when `Option.isNone(info.mtime)`. | `observed.seal?.mtime` becomes undefined instead of null. |
| `open returns the third read and its after-stamps when every attempt races a write` | Use `times: 0` in the open repeat. | Observed exactly one read, not three. |

The positive additionally checks that non-missing stat errors are returned, and that the exhausted read carries the third iteration's after-version. Reproduce with `node --test --test-name-pattern='embedded identity|unreported mtime|third read' packages/opencode-directorate/test/records-journal.test.ts`.

## Lease observation admission

`records-lease.test.ts`, **an existing lease with unreported mtime is fresh, not absent or as old as its payload**, passed on `sem-base` with a fresh foreign holder under fake filesystem mtime and clock. The one-site mutant `onNone: () => decodeLease(text).valueOrUndefined?.acquiredAt ?? now` in the read fallback failed the assertion that the lease's owner is held elsewhere. The positive also checks actual refusal without probing the foreign host's PID, then `None` after file removal. Reproduce with `node --test --test-name-pattern='lease with unreported mtime' packages/opencode-directorate/test/records-lease.test.ts`.

## Export copy admission

Both new cases in `records-fixes.test.ts` passed on `sem-base` and failed on exact, independent one-sided mutants of `export.ts`:

| Witness | Mutations | Assertion |
| --- | --- | --- |
| `the export copy excludes journal and epilogue records even when present` | Allow `commit.json`, then in a separate run allow `epilogue.owed`, in the canonical artifact predicate. | Unexpected entry `seal/commit.json` or `seal/epilogue.owed`. |
| `copying a saved snapshot rejects symlinks instead of following them` | Use `fs.stat` instead of `fs.lstat` in `copyArtifact`. | `copying a symlink must fail`. |

The quiescence fixture deliberately runs without the real provider's journal settle so the test checks the copy's own allowlist. Reproduce with `node --test --test-name-pattern='excludes journal|rejects symlinks' packages/opencode-directorate/test/records-fixes.test.ts`.

## Record file replacement

An individual record replacement is a write to a payload in a scoped temporary sibling, followed by one same-filesystem rename. Callers choose the scratch prefix and file mode. A reader can observe old or new text, but not a partially written payload. The replacement scope owns scratch cleanup. Settings uses the same replacer without a records-layer dependency. The file replacement guard checks canonical, private, complete outputs and cleanup.

## Store version and open

`StoreVersion` is equality over three independent stat observations: `commit.json`, `ledger.json`, and `seal.json`. A stamp includes inode, modification time, and size, without reading the file. It is null when the file is missing, but an existing file can have an unreported inode or mtime. Unexpected stat failures propagate. Whole-file replacements make changed observations visible to a writer even if the new text has the same size; this is not an ordered revision or a proof of unchanged contents.

`open` samples before and after reading the seal and optional ledger. It retries unequal observations up to three attempts total and returns the last read with its after-version if none agree. `load` and `open` keep the embedded seal identity; neither rewrites it or rejects it merely because it differs from the directory key.

## Export copy and archive publication

The body given to `ActiveSeal.quiesced` loads the saved seal and copies committed artifacts: the canonical seal, ledger and report, plus existing generations at or below the saved generation. Do not invent missing artifacts or include recovery markers and later captures. A failed quiesced copy prevents any CLI or ZIP work. Once the copy returns, the writer is free; the two slow steps run outside quiescence. Don’t treat `owner` reader markers as session IDs: current and former owners are collected separately, then combined and deduplicated with child sessions and non-owner reader IDs.

Both stages reject links and special files; regular files and directories remain distinct ZIP entries. An invalid artifact fails with its path; a ZIP encoding error or expiration fails with the existing archive diagnostic. The complete ZIP is linked from scoped staging only after the manifest and sink finish. The CLI and ZIP have separate deadlines. The §4.2 archive driver compares raw binary bytes and directory entries, rejects duplicates, and opens the central directory as well as streaming the entries.

## Pre-switch comparison

The pending journal and lease replacements were run in an isolated candidate overlay with the required binding changes, before switching this lane. No previous-release binding or stored fixture was edited.

| Comparison | Evidence |
| --- | --- |
| Incumbent judgment | 10,000 observations with seed `0xe2b283f4` through the real old and candidate `ServerLease.holder`. Includes missing files, unreported mtimes, equality and neighboring ages, future mtimes, fractional clocks, arbitrary holder host/token strings, finite legacy epoch extremes, login identity and PID outcomes, and invalid records. Public holder results agree. |
| Pair journal | 10,000 commits with seed `0x67b848a2` through the real old and candidate `Records.commit`. Compare ordered canonical renames and journal retirement, bytes for every write, and the final returned version. Mix all revision branches, an existing or missing pending pair, empty and nonempty report bodies, and different seal generations. |
| Placement release | Held placement and held vacate via `Deferred`: `RELEASE` leaves the one placement running, takes the successful placement directly to vacating, consumes a repeated release and vacates once. Passes on `sem-base` and candidate; mutant `placing.RELEASE → releasing` fails `release must not leave the active placement`. |
| Process overlap | Run the real two-module reload suite against `sem-base`: reference-first and candidate-first both pass. A separate same-runtime native probe checks all six native thunks, the `Reflect.set` property flags, unchanged token/bytes when the creator closes, synchronous fence and forget before held vacate, a native `released()` still pending until vacate and no loss callback on normal release. |
| Canonical bytes | §4.2 baseline/candidate driver passes 6/6: both codec directions, all interrupted-journal recovery schedules, finite epochs and actual live foreign leases, ZIP raw bytes/paths/types, and a central-directory open. Release/candidate is checked independently by `test/contracts.test.ts`. |

The temporary runner is `w1d-native-equivalence.mjs` in the wave scratch directory (SHA-256 `fff1622779d3152b835499d14b8f0b9b01827223aaf17572040f3e55f30167d2`), with `w1d-overlay-equivalence.log`, `w1d-draft-placement-negative.log`, `w1d-draft-wire.log` and `w1d-real-overlap.log`. For the comparison, place a copy of the runner in the candidate package root and run `node w1d-native-equivalence.mjs` from there. Set `W1D_BASE_RELEASE_MUTANT=1` for the one-sided placement negative. The runner stages historical source beside the candidate to use the same installed runtime, then removes staged files in its finalizer. The oracle's deep run and cold-read grading belong to the coordinator's integration gate.

## State-root selection and lease portability

`StateRoot` takes nonempty `DIRECTORATE_STATE_DIR`; otherwise use `XDG_STATE_HOME/opencode-directorate`, then `HOME` or `USERPROFILE` with `.local/state/opencode-directorate`. No root fails the layer. A custom root does not waive the default root lease: plugin storage and settings are also shared. Resolve and deduplicate the paths; always acquire the default root before the selected one. A refusal or error releases earlier roots via the acquisition scope.

The mechanism works for both Node and Bun, including overlapping module copies. An OS-owned file lock would be preferable but neither runtime offers one portably without a native addon. Bun-only FFI and macOS/BSD `O_EXLOCK` would not cover Node on Linux. The package ships TypeScript directly; it uses same-filesystem hard links and mtime instead. A local process known dead can be reclaimed at once; when no PID check is possible, a stalled holder can be reclaimed only after the lease age threshold.

## Lease placement and refresh

Each covered root stores `server.lease`. Write the full holder record in a scoped temporary sibling, seed the sibling mtime, then hard-link it to `server.lease`; the successful hard link is the grant. Stored `acquiredAt` is historical. Mtime is the heartbeat, treated as the observation time when unreported. A missing file is no incumbent. The stale boundary is strictly past 90 seconds. A fresh foreign host is kept without local PID probing; a fresh local holder is kept only if it is another PID and that PID is live. Malformed records, stale records, our own process's leftovers and dead local PIDs are reclaimable.

Only `LeaseContended` retries, up to three attempts including the first. The final failure carries the final link error. Move the judged file aside and compare its whole text before deletion. If the moved file is a different holder's, try to link it back; another arrival can prevent restoration, and the displaced holder notices on heartbeat. Vacate is token-qualified. Heartbeat changes only mtime, returns lost for a missing or different token, and treats a read/write error as still held for one more interval. A holder lookup checks covered roots in order and returns the first live foreign holder. `LeaseGranted` identifies the composite grant to `ServerLease.lost`; `HeldElsewhere` retains the foreign host only when needed and supplies the unchanged standby error.

## Holding protocol and native thunks

The machine has one independent holding scope per resolved root. `placing` invokes once; a release marks `ReleaseAfterPlacement` without leaving or restarting it. Successful placement reaches `holding`, or `releasing` if a release is queued. Refusal and failure are separate finals; either an unplaced outcome or an invocation error reaches `failed`, with the message chosen by its route. A 15-second delay follows each entry to `holding`. A beat that succeeds or errors resets the delay; an observed loss invokes loss notification. Release leaves holding or a running beat for vacate, where duplicate release is consumed; either vacate result reaches `released`.

The creator publishes before awaiting placement. All copies lazily find or install the same `lease@1` object slot, using the existing predicate and `Reflect.set`. A `${pid}:${resolvedRoot}` entry contains only `onLost(listener)`, `ready()`, `release()`, `released()`, `retain()` and `token()` with the existing native function and Promise types. The creator owns the actor, scope, count, let-go mark, loss listeners and publication identity. Final release synchronously sets the fence and forgets only the same entry before sending `RELEASE`; no actor or Effect travels through the slot. A refused retain waits for that holding to stop before trying fresh placement. `ready()` reports whether the placement settled to holding, beating, or releasing. `released()` waits for a terminal holding; a nonlast release does not send a machine event.

`onLost` calls a listener immediately if already lost; otherwise register and return an unsubscribe. Detected loss forgets that holding and drains the callbacks. `lost(grant)` completes once on token mismatch or detected loss, and its callback finalizer unsubscribes from all roots. Ordinary release is not a loss notification to an existing subscriber; a subsequent registration with the old composite token completes on mismatch.

## Record files and pair recovery

Records captures the filesystem and state root in its layer. A seal directory contains canonical seal, ledger and report files, generation-specific capture artifacts and private recovery markers. Records takes no lock: `ServerLease` coordinates processes and the active Review writer orders commits to a seal. Private replacement uses the target directory's filesystem, writing a payload in a scoped temporary sibling and renaming it whole with the designated mode; Settings shares the replacer. The raw record read distinguishes a missing file from damage, and codec failures are reported with the requested seal ID. Unknown seal IDs get lookup- or door-specific guidance.

`Journal` holds the two canonical texts in an outer `{ledger: string, seal: string}`. Validate before encoding new seal and ledger values. Renaming the complete `commit.json` is the pair commit point. Until retirement, authoritative reads prefer it even if one or both canonical files have already been replaced. A read never repairs it. Apply writes ledger then seal and removes the journal only after both succeeded; a failed canonical apply or retirement after commit is logged, leaving authoritative journal recovery for a later writer. Apply copies the raw inner texts; only readers decode the particular document they load.

Single-file writes use `afterJournalApplied` so a previous committed pair cannot shadow or undo them. Filing and a quiesced copy also settle first. A new pair can supersede a pending one. Commit chooses report, pair, ledger, seal, then no write, and returns the post-branch observation even in the no-write path. The caller's Review writer serializes these commits; Records' commit is uninterruptible. A failed directory creation body keeps the directory if seal or journal has committed, otherwise cleans up.

## Record observation and discovery

`StoreVersion` compares three independent stat stamps for equality, never order. Each stamp has inode, mtime and size. A missing file is a null stamp; a file with unreported mtime has a non-null stamp with null mtime. Unreadable stat failures propagate. `open` samples before and after reading the seal and optional ledger; retry mismatches up to three attempts total and on exhaustion return the last read with its after-version. That is not a consistency guarantee. `load` and `open` preserve the embedded seal identity even if it differs from the requested directory ID; the requested ID selects the ledger and stat paths.

Optional missing ledgers become an empty dossier; required (such as a reported review's ledger) or malformed ones fail with damage. `find` logs damage and returns no seal but does not warn on absence. Discovery walks valid keys newest first. `list` filters by repository and limits output; `listWithout` removes skip keys before any read. `openSeals` quietly drops unreadable, absent or damaged records and keeps only unreported seals accepted by the caller.

Each generation owns its diff and worktree snapshot. The first uses `diff.patch` and `snapshot`; later generations use `diff.g<N>.patch` and `snapshot.g<N>`. New capture writes don't implicitly rewrite earlier generations. `generationOf` recognizes only these artifact shapes and returns no generation for canonical files or private recovery markers.

## Report publication and epilogue

Report publication applies any pending pair, then writes an empty `epilogue.owed` marker followed by `report.md`, then the reported seal. It does not pair-commit the report with the seal. Directory scanning checks the marker independently of seal phase; Review filters its own reported seals before recovering delayed epilogues. Only `epilogueDone` clears the marker after cleanup. It is private to the store and never copied to exports. A missing or unreadable published report keeps the existing report-missing fallback text.

## ActiveSeal port

Records declares the `ActiveSeal` port; Review supplies it. `active` asks for an unreported association for the session, and `directory` obtains its working directory when the host knows it. `claimed` observes whether a live writer exists; it neither claims nor guarantees the observation remains true.

`quiesced` is a wait on the Review family. Its provider first settles the journal, then runs the copy body while no write begins; completion or interruption releases the holder. Reported reviews can also be copied this way. The port preserves the copy body's own errors and reports unavailable review access via `SealUnavailable` with the provider's original explanation. Only the copy is inside the wait. CLI reads and compression happen afterward.

## Export selection and publication

The slash command prompts; the tools return selection metadata or an unredacted local path, not an upload. Listing selects the project and its registered worktrees, filters on strict `id < before`, and returns 50 per page with lookahead. The active seal is queried on only the first page and returned only if its root matches.

Quiesced copy selects existing canonical seal, ledger and report files and artifact generations up to and including the committed generation; it excludes later captures, the journal and the epilogue marker. Reject links and special files rather than following them. Enumerate current and former owner sessions separately from reader receipts; `owner` receipts do not denote session IDs. Then deduplicate with child and non-owner reader sessions, preserving first occurrence. Missing expected files and child runs without a session are manifest evidence, not fabricated entries.

The host does not expose transcript or log reads, so OpenCode CLI is the boundary. A transcript is accepted only after a successful command and a decoded matching session ID; a successful log is accepted as raw bytes. Unavailable outputs and unrecognized IDs yield manifest warnings. CLI and ZIP execution have separate two-minute budgets. ZIP writing streams ordinary entries, including directories and binary files; a failed copy, manifest, ZIP sink, or ZIP deadline does not link a final archive. Only a complete ZIP is hard-linked out of scoped staging into the local exports directory.

## Contract checkpoint

The wire driver uses each revision's own services. The candidate binds genuine `RecordWrites` and `ReportPublication`, while the frozen binding still supplies `Records` and `settle`. The pair driver rebuilds the Records layer with its injected filesystem before `commit`, so rename and journal-retirement faults reach the actual implementation. Its clean run calls `ReportPublication.publish` and checks report and marker bytes and acknowledgement. The archive driver calls the selected journal operation before copying and separately injects a failing ZIP sink. In production, Review's quiesced port calls `RecordWrites.applyPendingJournal` before running the copy body.

Of the 118 original Records ledger rows, 48 have resolutions, including 20 for agreements across owners or runtime copies. The other 70 blocks remain live: unchanged code and an adjacent test or protocol paragraph are not transfers. In particular, the reclaim race, refresh failures and cleanup order retain their original blocks where the existing controls do not pin the whole rule.

## Repair 02: reviewer checks

The G3 virtual file appends an export to the real holding selectors: `activeStatus` applied to a Pilot is denied, and `holdingIsLive` applied to a Holding is allowed. Dispatch arms the replacement fault during report publication, observes the failure and unchanged seal, then disarms and retries. The restart test counts the journal reads through a single filesystem injected into the fresh Records layer. The Review machine protocol similarly obtains its bureau capabilities from one fault-injected layer; its separate outer Records represents the independent recovery observer.

The installed Effect version is **4.1.0**. `StoredLease.acquiredAt` is finite branded `EpochMillis` on the numeric wire. The `unreported mtime` lease fixture plants an old `acquiredAt`, advances time twice past the stale window, and refuses a foreign holder using the observed `DateTime.Utc`; removing the file returns no incumbent. The 90-second fixture tests refusal at equality and reclamation one millisecond later. The version fixture independently checks a missing stamp, an unreported branded mtime inside an existing stamp, and propagation of an unrelated stat error. Retention's fixture keeps unknown mtime and exact cutoff equality, and allows deletion only with strictly older evidence.

Heartbeat now returns `LeaseKept` or `LeaseLost`. The generated holding roots still number ten; their live heartbeat output generator exercises both cases. The paired runner `w1d-beat-equivalence.mjs` (SHA-256 `35ee24ba24cc3191408c78d65513e12cc71a2b366a24689d73036a76b58d020c`) exposes the old private effect only in a virtual source file, and runs it and the actual candidate file service through 10,000 identical observations (seed `0x47efa871`). Outcomes, mtime write arguments, and debug traces agree for owned, missing, wrong-token, malformed, and read/stat/write-error cases. Run a copy of the runner from the candidate package root. The existing placement, journal, and incumbent comparisons are retained above.

| Baseline edge | Classification and disposition |
| --- | --- |
| Failed `Reflect.set` | Requires a nonstandard global slot descriptor or equivalent interference. A failed installation can be observable because the returned object need not be discoverable by the next copy. No throw, fallback cache, or descriptor change was introduced. For an ordinary slot, the mixed-source probe pins all three descriptor flags and all six native thunks. |
| Inherited property | A matching inherited slot is reachable with a supplied prototype; `Predicate.hasProperty` still accepts it. No own-property requirement was added. |
| Interrupted placement without refusal | The wait fallback can see pending placement when its wait exits without terminal evidence; no refusal still follows the baseline grant mapping. The normal `RELEASE`-during-placement path is not interruption and has its own admission test. |
| Retain while placement later fails | A joining copy can increment before `ready()` returns false. Registration and release still make the same decisions; no compensating decrement was added. |
| Root acquire cleanup | Typed failure reaches `tapError` and refusal explicitly closes the acquisition scope. Interruption is not a typed failure and is not widened to immediate cleanup; the parent still owns the forked scope. |

The lease expiry threshold, placement alternatives, last-user release and journal rows were reviewed against their original text. Restore-only examples include the exact last-release sequence and retain fence (Q5/Z1 do not independently cover all finalization), identity-conditional forget, conditional removal and restoration, the journal-as-authority code comment, journal retention inputs, and the full retry policy (the three-attempt bound itself has its own matched test). No restored block is counted as a resolution.

## Closure after repair 02

The journal test records actual successful renames and journal removal around an injected canonical seal replacement failure. It checks both raw journal payloads, canonical files between the two replacements, authoritative reads without writes, the logged-but-successful commit, and retirement only after both replay writes. On unchanged `sem-base`, the transplanted test passed. Separate one-site mutations (early journal removal, propagating the post-commit replacement failure, and reading the old canonical seal instead of the journal) failed at the operation trace, typed failure, and seal generation respectively. See `w1d-closure-journal-admission.log`.

The record-name test independently fixes the canonical allowlist, both generation-zero spellings, numbered names and parses, and the exclusions. Four separate `sem-base` mutants fail by admitting `commit.json`, numbering either generation-zero name, or ignoring the numbered snapshot group. A fifth mutant removes the journal only from the retention evidence: the retention race then loses the newly committed pair. This is separate from the already-admitted ZIP mutant that incorrectly includes the journal. See `w1d-closure-artifacts-admission.log`.

The lookup tests keep the typed ID hints, searched root, required/optional distinction and underlying decoder or filesystem failure separate. Only the real private baseline error classes were exposed to the test. Mutants substituted a door hint for a lookup, removed the searched root, separately erased schema and I/O details, or returned an empty ledger when required. The root-selection test builds the actual lease service across XDG, HOME, USERPROFILE, and explicit or absent overrides; suppressing the override or USERPROFILE fallback and removing deduplication each failed. All three witnesses passed before mutation on `sem-base`. See `w1d-closure-lookup-root-admission.log` and `w1d-closure-required-ledger-admission.log`.

The reclaim test puts a fresh foreign lease in place after the contender judges the stale one and before the move. A second schedule puts a third lease in place after the move. The actual contender restores the first replacement when the name is free, respects the third lease when it is not, and cleans the moved file in both schedules. Baseline mutations that omit restoration or overwrite the third owner fail. The real release test also asserts the literal on-disk lease name, removal with the owning token, and byte preservation with the same PID and a different token. Renaming the lease or dropping the token check is caught. See `w1d-closure-reclaim-admission.log` and `w1d-closure-vacate-admission.log`.

The discovery witness passed on `sem-base` with its original Records service and on the candidate with its actual RecordDiscovery service. Separate baseline negatives caught oldest-first listing, applying limit before repository selection, reading skipped IDs anyway, using the warning lookup for the open scan, and returning an already reported seal. See `w1d-closure-discovery-admission.log`.

The freshness witness uses literal 15- and 90-second clocks, not the constants under test. It checks that heartbeat changes only mtime, and that a foreign holder is fresh at precisely 90 seconds and stale one millisecond later even though its stored `acquiredAt` is older. Shortening the duration, consulting the payload time instead, and rewriting the lease bytes all fail independently on `sem-base`. See `w1d-closure-age-admission.log`.

## Reload fixture isolation

Repair 02's locked CI passed the oracle and package tests, but the mutation runner failed traversing a lease reload fixture in its pristine package while the fixture was being removed. The Records test now stages its second full source graph under the system temporary directory, links to the originating package's installed dependencies, asserts the service class is a distinct module instance, and keeps test-owned cleanup. The runner, shared overlap test, and production registry are unchanged.

## Filing witness

One injected filesystem records successful replacements during a real publication with a pending pair. The order is old ledger, old seal, owed marker, report, reported seal. The case also checks the absent-report diagnostic, exact published text and seal, and discovery before and after marker acknowledgement. It passed on `sem-base`; independent mutants for premature publication, sealing before the report, a no-op acknowledgement, and a missing diagnostic all failed. See `w1d-closure-publication-admission.log`.

## Retention observation order

One fresh filesystem records directory stat, writer query, each write-evidence stat, and removal. Missing mtime and stat failure end the scan before the query; a live writer ends it before the record stats; an unclaimed eligible directory is deleted only after those checks. The same witness passed on `sem-base`; assuming unknown age was old and skipping the writer query each failed at the observed sequence. See `w1d-closure-retention-order-admission.log`.

## Version observation and stable open

The version witness forbids record-byte reads, verifies the three canonical stat requests, and varies each file's inode independently. Equality holds for a resample of the same observations and fails symmetrically when any one changes. Neither the test nor the comparator claims that every external edit changes metadata. The stable open trace verifies that one successful attempt reads the optional ledger eagerly between two observations; the separate racing and pending-journal cases continue to pin exhaustion and journal authority. Both new witnesses passed on `sem-base`; negatives ignored a stamp for equality, omitted its stat, repeated an already stable attempt, or skipped the ledger read. See `w1d-closure-version-admission.log`.

## Export session selection

The real copy test stores a current owner, former owners, a linked child, an unlinked launch, and repeated reader receipts including `owner`. The resulting IDs keep first occurrence across the producers without exporting `owner` as a session. The witness passes on `sem-base`, and separately fails when the receipt filter is removed or the owner history is skipped. See `w1d-closure-export-sessions-admission.log`.

## Replacement and lookup witnesses

The replacement probe pauses at the actual rename to read both complete payloads, verify the sibling directory and requested mode, then inject a refusal and retry. Both exits clean scratch, and only success installs the new bytes. It passed on `sem-base`; independent mutations for the prefix, mode, and write-before-rename order each failed. The two existing lookup tests separately caught a missing damage warning and routing absence through the warning path. See `w1d-closure-replace-admission.log` and `w1d-closure-find-admission.log`.

## Placement refusal

The real contender tries a fresh live local lease and then a fresh remote lease. Both produce a refusal with the incumbent PID and leave its canonical bytes unchanged on release. Only the remote result and its typed standby error carry the host, and both messages are checked exactly. On `sem-base`, dropping the host from either boundary or mapping refusal to a grant fails independently. See `w1d-closure-refusal-admission.log`.

The contention witness intercepts each actual link, confirms that the previous orphan is gone and that the same fully written source is staged under the root, then introduces a fresh orphan and a distinct link error. It checks exactly three attempts, the final `LeaseUnplaced` reason, and no on-disk remnants. The unchanged baseline passed; two attempts, skipping orphan removal, and discarding the last link diagnostic failed independently. See `w1d-closure-contention-admission.log`.

## Heartbeat fault through takeover

A live actor sees a read failure and then repeated write failures without refreshing its mtime or notifying loss. Each beat still arms the next timer. At the stale boundary a contender still observes the old live holder; one millisecond later it takes over. Once reads resume, the old actor reports loss at its next beat and cannot vacate the replacement. The baseline passed the same test; treating failures as loss instead of arming the next heartbeat was caught. See `w1d-closure-heartbeat-fault-admission.log`.

The real `holder` scan checks both roots, prefers the default when both have live foreign holders, and ignores this process's own leftover. The baseline passes; reversing the loop returns the wrong PID and restricting the loop to the default root hides the sole live holder at the override. See `w1d-closure-holder-admission.log`.

The capture witness performs both actual diff writes and reads and verifies the retained bytes at the two canonical generation paths. On `sem-base` the witness passes, but forcing both writes through the generation-zero path fails at the current-path assertion. See `w1d-closure-capture-diff-admission.log`.

The archive failure witness tests the writer directly, independently of the copy's own symlink guard. It then waits for a stalled sink to consume the encoded entries before advancing the clock and checking the typed timeout diagnostic. On `sem-base`, following the symlink and substituting an untyped timeout failure are both caught. See `w1d-closure-archive-admission.log`.

The CLI witness records the actual executable and arguments at the spawner before substituting a local child process. On `sem-base` and the candidate, export asks for the session transcript, then the non-following event log, only after releasing the review. Independent mutations changing the transcript subcommand or enabling log follow both fail. See `w1d-closure-cli-admission.log`.

## Registry entry identity

The old holding detects loss at a real heartbeat. The same PID then acquires a fresh holding at the same root, while the old activation still owns its release. Releasing that old activation leaves the replacement's exact registry object and lease in place. The baseline passes; deleting the registry entry by PID/root without checking the holding's identity removes the replacement and fails. See `w1d-closure-forget-admission.log`.

The native slot witness saves and restores the test process descriptor. It starts without a slot, checks that layer construction does not install it, then acquires two roots and verifies the installed flags, six entry keys and stable object identity through both releases. The baseline passes, while nonenumerable installation and replacing the existing registry each fail their corresponding assertion. See `w1d-closure-registry-admission.log`. The prior mixed-revision comparison still covers the native Promise shapes and both import orders.

## Write-side validation

The test deliberately corrupts freshly constructed in-memory seal and ledger values. Each single-file and pair write defects before replacing either canonical document or committing a journal. The baseline passes; replacing either actual encoder with unchecked JSON serialization independently fails at the defect assertion. See `w1d-closure-encoding-admission.log`.

## Pending placement and readiness

The fixture blocks the actual hard link and starts a second acquisition on the same root before unblocking it. The pending entry is visible to both, but its native `ready()` has not returned; after the link, both acquisitions share one token and one link. Releasing just the first leaves the file visible; the last vacates it, and `ready()` on the terminated holding is false. The test passes on `sem-base`; withholding the pending entry and reporting ready unconditionally are caught separately. See `w1d-closure-pending-admission.log`.

## Last release and refusal cleanup

The last-release witness holds the real rename. A nonlast close does not start vacate. The last close synchronously forgets the entry and refuses a retain, then waits while the file still exists, and finally removes it exactly once. Omitting either synchronous step fails independently on `sem-base`. The existing covered-root refusal test also passes on `sem-base` and catches omitting the scope close when a later root refuses. See `w1d-closure-release-order-admission.log` and `w1d-closure-root-refusal-admission.log`.

The listener witness removes the actual file, advances the real holding through its heartbeat, and checks unsubscribe, once-only callbacks, late delivery, and the grant waiter. Ordinary release does not notify an existing native listener, but a new `lost` call against the old token completes. That distinction is baseline behavior, not a new release policy. On `sem-base`, removing unsubscribe or late delivery fails independently. See `w1d-closure-loss-listener-admission.log`.

The pending-placement witness also checks the canonical root and full payload with a fixed clock. The token on disk must equal the token in both grants. The updated test passes on `sem-base`; substituting a failure for successful placement or substituting a different token at the placement invoke each fails. See `w1d-closure-placement-input-admission.log`.

## Records entry and consumers

`src/records/records.ts` is the Records entry used by the plugin composition root and Review. Records owns the repository, state root, retention, lease and ZIP; Review supplies the `ActiveSeal` port instead of Records owning a Review actor. The composition root installs the Records layer, uses the lease to gate activation, and registers the export command and tools. The three narrow read-facing capabilities and `RecordWrites` are built with the repository from one filesystem and state root.

The export tool and `/directorate-export` meet different contracts: the tool writes an unredacted ZIP locally for one existing seal and returns its path; the slash command forwards a prompt for selection and tool use, never an upload. The existing plugin setup tests passed against `sem-base`; bypassing the tool's actual export or renaming the command fails at the missing rejection or missing registration respectively. See `w1d-closure-export-entry-admission.log`.

## Holding lifecycle and retain eligibility

Chart 35 now also cites the release-during-beat test. It holds a real actor's heartbeat invocation, sends `RELEASE`, and checks that the invoke is interrupted and the original root and token reach vacate exactly once. The adapted witness passed on `sem-base`; consuming the release without leaving the beat fails. See `w1d-closure-beat-release-admission.log`.

The native retain thunk must refuse a terminal lost holding even before its user calls release. Admitting `lost` through the baseline's running-state guard fails that assertion. The same terminal guard excludes refused and failed outcomes, while the separate last-release witness pins the synchronous let-go fence. See `w1d-closure-final-admission.log`.

## Review commit handoff

Review's serialized writer stages a revision before invoking `Records.commit`. Records writes just the supplied changes (publication, pair, single file, or no write), then reads the resulting version; it does not arbitrate between writers. Review adopts the committed receipt, not the staged revision: the inline path calls `inner.adopt` with the result of `base.commit`, and the command path returns it with `finished`. The activation-close chaos test ties that lifecycle to the server lease: another activation still cannot enter while the first writer is committing.

The branch/version test checks all five commit cases. The interruption witness holds the real seal replacement, interrupts the writer, and checks that the new seal and unchanged ledger are on disk after it settles. The witness passed on `sem-base`; removing the commit's interruption mask fails with the old generation still on disk. See `w1d-closure-final-admission.log`.

## Gemini recheck and handoff

All 118 original Records rows are resolved. The six rechecked rows distinguish runtime modes from behavior: `PlacementEvidence` is the tagged placement mode; discovery order, generation-specific capture writes, and the retention inputs are regressions, not modes. The discovery negative removes the descending reversal. The capture negative sends both generations' snapshots to the zero-generation path and overwrites the earlier bytes. Retention now includes an aged non-seal sibling; passing raw directory names or dropping `commit.json` from write evidence fails separately.

The standalone ledger is read immediately after the write, before a later replay is allowed to run. Both skipping the pre-write replay and moving it after the standalone write make the immediate read see the old ledger. The lease test now drives the joining module through its actual acquisition path: it reaches the old retain thunk just as the last scope closes, waits on `released` while the old rename is held, then places a fresh token at the empty path. Skipping the wait or the retain fence fails independently.

The approved H3 correction changes only its mutation: the deliberately forbidden scan calls `discovery.list()`, so the test sees the extra scan rather than a missing-method error. The previous broad stress run passed five times and failed on pass 6 in the malformed epoch Ship-writer fixture; pass 7 did not run. The final candidate applies the exact test delta from `6dd4b076379cb1afedbcd2df985b0d9aab2ac80d`: wait for the native stop bulletin and read the claim back, testing inbox delivery and execution failure independently. No production timing or claims code changes in that delta.

The W1-d promises in `refactor/budget.json` are now zero for every G/L gate. No other owner's promise changed. The independent Records grade, 70/77, applies only to `8bdcbf9` (grade retained at `b793122d`), not the final candidate.

The `sem/w1-d-evidence` local branch retains the matched witness logs, exact wire and reload reports, and reconstruction patch, indexed by candidate SHA and SHA-256. `sem/w1-d` itself remains at the exact repair-02 checkpoint.

## Disposition of the seven cold-read omissions

The Records packet graded 70/77 at `8bdcbf9` is byte-identical to the Records source in `2cf535a`. This follow-up preserves behavior and makes five details easier to find:

- **§4.5:** `lease/holding.ts` sets `retainsFenced` and forgets the registry entry synchronously before `sendAndAwait(RELEASE)`; the native retain thunk checks that fence first. Q5 now targets the renamed condition, with the same mutation and guard.
- **§7.3:** `version.ts` uses `stampOrNullIfMissing`; only `PlatformError/NotFound` becomes a null stamp. An existing file with unavailable mtime still has a stamp, and other stat failures propagate.
- **§7.9:** `retention.ts` names the absent `ActiveSeal` result `unclaimed` (`false`). An installed service still supplies the actual claim check.
- **§7.10:** `hasMtimeStrictlyBefore` uses `<`, and every checked write must be missing or satisfy it before removal. Unknown or equal mtime is not old. The directory, claim, write-evidence and removal order is unchanged.
- **§9.7:** `archive.ts` walks entries without following links: it uses `lstat`, recurses into directories, streams regular files, and fails any remaining entry type. This is the ZIP writer's check, independent of `export-copy.ts`. The existing direct archive test reaches the writer without invoking the copier.

Two omissions do not require a source change. In `lease/registry.ts:3–10`, `LeaseHolding` declares the full native surface (`onLost`, `ready`, `release`, `released`, `retain`, `token`); the registry uses that interface rather than an actor. Question 4 asks what a second copy finds and how retention, release, and loss work; it does not explicitly ask the reader to enumerate every member (§4.2). In `export.ts:48–51,66,75`, `makeTempDirectoryScoped` is enclosed in `Effect.scoped`, and `publishFinishedArchive` is called within that scope. Question 9 asks when the final ZIP becomes visible, not which scope owns the staging directory (§9.8). These are omissions against the frozen key, but the prompt is less specific than the scoring requirements. The handle, registry wire and staging source are unchanged.

The pre-revision SHA `2cf535aebc083de1510c755364d28da6814707cc` passed locked `check`, CI (95/95 controls; unmutated baseline green), all seven stress passes, and `sem-base` wire/reload. Ordinary package runs exercised `v0.2.0` wire and both reload orders. Those results do not certify the revised SHA; its runs are recorded separately in the local evidence ref.
