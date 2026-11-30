## W1-e seal views

Captured before the split at `aa734c46ce20b8883800b2505e7ff9f3eef6c221` (the original `views.ts` also matches `sem-base`):

| Original closure or state | Owner and lifetime | Release/reload |
| --- | --- | --- |
| `outputPage` captures `bytes` and `lines` in `room`, `fits`, and `take` | One synchronous rendered page. `room`'s own counters are speculative for that call. No service or Effect Scope. | Dropped when the presentation call returns; nothing shared across calls or reloads. |
| `renderRegions`' loading callback captures the seal, reader, and split patch; `regionBody` mutates a local body, and hunk numbering mutates local old/new counters | One `renderRegions` evaluation; each concurrent load owns its body and counters. Records and content own I/O. | No new acquisition or finalizer; ephemeral arrays and references are discarded on completion or interruption. |
| `listFiles.tree`, installed-entry iteration, and history's blob/command callbacks capture the current repo, query, and yielded Git/filesystem/path services | One evaluation of the corresponding view. The sets for listing and filtering are per call, not retained tables. | Git and platform services continue to own their resources and finalizers. Views register none; no reload state. |
| Diff tool callback captures its input and actor; the coverage transition remains at the read-tool door | One door request. Coverage still owns selection accounting, offsets and receipt writes. | The door retains its existing lifetime and commit rules; views do not gain write authority. |

The presentation budget leaves room below OpenCode's tool-result preview cutoff (2,000 lines or 50 KiB). It counts charged lines and their UTF-8 bytes plus a line terminator, not all text in the final tool reply. A first region can overdraw it to make progress; continuation and other framing are not fully charged.

## Baseline and equivalence evidence

- P8 characterisation: exact UTF-8 fit/overflow with one- to four-byte text; no receipts for missing, partial, or undisplayed regions; IDs outrank file and permit the first region to exceed the 600-line target; exact file-preview segments and next source line. The tests pass on `sem-base`; independent byte-count, partial-receipt, missing-mark, ID-precedence, first-chunk and file-segmentation mutants failed the named assertions. Existing first-line, first-offset and colon-name guards also failed independent baseline mutations. Carry stays with Coverage.
- The temporary property compared the unchanged `sem-base` production paginator against the candidate used at cutover: seed `1926075377`, 10,000 exact rendered strings and receipt lists. Its cases include missing and empty bodies, explicit and remembered offsets, both reported/open continuations, forced oversized headings and lines, multibyte and line-count pressure, and multiple regions. The candidate-only character-count mutant failed at case 4. See the proof commit and `equivalence-mutant.py` under the external `sem-seal-views-evidence` directory recorded in the handoff.
- No existing control mutates a moved anchor. Chart 19 still resolves the same `export const pageRegions =` anchor, now in `region-page.ts`. Docs and ownership edits concern only the views unit.

## Consumer handoff

`views.ts` preserves its exports and keeps existing callers. Records' `readDiff` consumer moves to `region-page.ts` (later `CaptureArtifacts` patch should target it). Git calls for grep and tree listing stay in `views.ts`; history's `hasCommit`, `revParse`, and raw `run` calls, plus its `GitFailed` translation, move to `history.ts`. `tools.ts` only hands view selection and the input cursor to `DiffPageRequest`; no door or registration contract changes.
