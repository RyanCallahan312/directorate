# Seal capture

## Compare pinned ends or the worktree

Capture gets one diff from Git with both NUL-delimited raw records and patch sections. The raw records supply exact names; sections are paired in the same order. Worktree capture sends `base -- <scope>`; commit capture sends the resolved `base` and `head` SHAs, never a ref to resolve again. An empty commit pair is valid and produces no files or regions. If decoding finds that Git listed different files than it diffed, the mismatch is retryable for a worktree comparison and final for a pinned pair. A failed Git command is not a decode mismatch.

After the tracked patch, worktree capture reads the untracked list under the same scope. Recreated staged deletions replace their tracked deletion with a net comparison. Unwatched paths and any tracked non-deletion the snapshot saw as deleted are rediffed from their versions; this includes paths below a directory junction the worktree policy would not traverse. A rediffed rename also diffs its old path as removed. Assembly receives the retained tracked pieces, then untracked pieces, then rediffs, without changing the assembler's ordering or withholding rules.

## Compare captured file versions

A version carries the bytes to write, Git mode, and, for a live link, its bare target. The base's link blob is just the target, so equality compares matching modes and base bytes against the bare target when present. Two absent versions match; exactly one absent version differs. An absent base mode skips the blob read; an entry without a blob, such as a submodule, has no base version.

Only differing versions get scratch space. Absent sides use `/dev/null`; present sides use the captured buffers, not the live paths. The scratch scope owns the temporary files. Git's `--no-index` accepts exit 0 or 1; the rendered patch substitutes actual paths, modes and binary header labels, not the scratch names or modes.

An untracked excluded file gets a stub, not a byte read. A missing replacement leaves the tracked deletion in place. When a deletion lacks a base blob and a replacement exists, the original deletion text precedes the generated addition. For excluded unwatched files, use presence and base mode without fetching bytes; a removed rename source skips the presence or live-entry read.

## Snapshot and publish the generation

One attempt resets the candidate generation's snapshot, then lists the worktree's changed paths, if any. It signs them all but snapshots only returned buffers for non-excluded paths. The before-capture hook runs after that stage. After assembling the diff, remove any snapshot at a renamed destination whose source was excluded, then write the patch. Tombstones are the sorted union of deleted signatures and, for whole-file targets, deleted file rows. The closing fingerprint is read after the patch write; compare it with the signing-pass fingerprint for worktree targets. A mismatch is drift. This comparison is not a lock and does not claim to detect edits that leave the same final signatures.

Only the successful attempt returns updated containment, and the existing Review/Records commit still chooses which generation readers see. Repinning asks the same containment transition to update the ends and increment both `gen` and `refreshes`. A worktree delta compares the sorted union of signature keys. A commit delta unions the two endpoint diffs, sorts them and reports base movement separately; an unfetched observation reports its reason without asking either side for changed files. Comparing two captured worktrees uses their recorded signatures, not another live read.

## Paths target geometry

Paths capture lists tracked and untracked names using the requested literal scope, deduplicates them, and sorts by path before the concurrent file reads. `changed` controls status, not membership. Excluded paths use a presence check without reading content; absent paths produce deletion rows, and binary files and submodules contribute no regions. Each readable file is divided into at most 300 lines **per region**, not capped at 300 lines per file. Region IDs span files in order; the key hashes the path, starting line and chunk text separated by NULs. Patch coordinates are zero and the patch is empty because these regions are file ranges, not patch slices.

## Focused admissions

`53e7dd07379cefbf5467f268e566842630bb4a14` already moved whole-file capture and version patching; the exact version-match G3 fixture is present in the pinned tree. The accepted Containment proof and the retry/exhaustion, terminal failure, closing fingerprint, raw transport and deadline admissions are recorded in [Seal and session boundaries](seal-sessions.md). This unit changes neither deadlines nor the Containment codec, and the existing retry ledger row stays in `w1-e.json`.

For §4.5, `cbede96199479d784c33c30369856e7a4e63be85` adds the temporary whole-file comparison without switching production; `6f3274c48f4965a92220d229f471aa5e4919dbae` switches. Both ran the same 10,000 cases with seed `w1-e/whole-file-capture-v1`, comparing exact file/region objects, IDs, hashes and patch text. Both check the scoped tracked/untracked call arguments and forbid byte reads of excluded paths. The mechanics do not introduce a provider, a new actor route, or a new service. Records and Git's native capability projections belong to their already accepted respective units.

Focused baseline runs used `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`) and private package Effect 4.1.0 dependencies. Run `bun run --cwd packages/opencode-directorate test:file <file>`, with `--test-name-pattern` for the cited existing title prefix:

| Witness | Green baseline and matched mutation |
| --- | --- |
| `paths capture enumerates scoped files` (`seal-capture-paths.test.ts`) | Literal bracketed scope, sorted mixed tracked/untracked rows, withheld and deleted rows, chunk bounds, global IDs, the last Unicode hash and empty patch. Independently changing `300` to `299`, removing the path sort, and omitting the tracked listing's scope each failed the corresponding expected geometry, order or membership. |
| `range capture keeps the resolved commit` (same file) | Moving `HEAD` after resolving ends does not change the captured patch. Advancing the base to the head yields empty artifacts in generation 1 with one refresh. Replacing only the raw diff's pinned head with `HEAD` missed `+pinned`; not incrementing `gen` failed the refreshed pins/counters assertion. |
| `range: base moved to head` (`review-refresh.test.ts`) | Empty target reopens the old finding as no longer in the change. Keeping the old file rows on an empty comparison changed the reason to code drift instead. |
| `seal race: an edit during capture` (`review-capture.test.ts`) | Diff and snapshot both contain the second edit. Skipping the closing mismatch check yielded the first edit in the snapshot. |
| `a recreated staged deletion` (same file) | A replacement gets a net patch but an identical recreation disappears. Treating all same-mode buffers as equal omitted the `-original` section. |
| `a diff seal covers an assume-unchanged edit` (same file) | The captured edit is diffed even though Git hides it. Omitting the unwatched paths returned no file rows. |
| `a file renamed from a secret path stays withheld` (`review-refresh.test.ts`) | Secret rename publishes no snapshot destination. Omitting the drop step left the snapshot file on disk. |

## Native-root handoff

The pinned Seal tree still builds with `Git` and `Records`. At native root `16ae295d5bd0d0173df1b1bc31ca147a6db3dd91`, use `CaptureArtifacts` for reset, snapshot writes and drops, and the patch write. Use `GitCommands` for raw diff, `ls-files`, mode and blob lookups, and scratch `--no-index`; use `GitListing` for `changes`, `untracked`, and both `diffNames`. Preserve the native order: obtain artifact and worktree capabilities before reset; read the tracked patch before obtaining the untracked list for a worktree, not for a commit pair. In whole-file capture, obtain commands, then Worktree, then the listing capability while setting up the two concurrent reads.

`seal.ts` is the remaining consumer of the `settled` capture alias on both parents. Review lifecycle already calls `retryCaptureOnDrift`; remove both the old re-export and its underlying alias together. Keep `capture`, `repinned`, `changesSinceSeal`, `changedBetween`, and `retryCaptureOnDrift` at their existing entry locations. Report still uses `changesSinceSeal`; Review still uses the other capture operations. Keep the statechart's `CaptureDrift` and `repinned` anchors. The pinned lane already checks `old.matches(now)` in `version-patch.ts`; at `16ae295` reapply the accepted version-match fixture move from `53e7dd0`.

Register `test/seal-capture-paths.test.ts` under the Seal lane's ownership. Copy the pinned layout's `capture-paths.ts` and `version-patch.ts` entries at the native join. The content side supplies `linesOf`/`looksBinary`; the diff side supplies assembly, region building and path quoting; the raw decoder supplies `RawDiff` and `Piece`. The native root still defines the latter in `diff.ts` before the adjacent decoder move, so join that move or adapt just these imports. Leave `seal-units.test.ts` and the previously admitted retry ledger row alone; the lane owner handles shared manifests and budget.
