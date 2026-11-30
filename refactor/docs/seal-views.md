## W1-e seal views

Captured before the split at `aa734c46ce20b8883800b2505e7ff9f3eef6c221` (the original `views.ts` also matches `sem-base`):

| Original closure or state | Owner and lifetime | Release/reload |
| --- | --- | --- |
| `outputPage` captures `bytes` and `lines` in `room`, `fits`, and `take` | One synchronous rendered page. `room`'s own counters are speculative for that call. No service or Effect Scope. | Dropped when the presentation call returns; nothing shared across calls or reloads. |
| `renderRegions`' loading callback captures the seal, reader, and split patch; `regionBody` mutates a local body, and hunk numbering mutates local old/new counters | One `renderRegions` evaluation; each concurrent load owns its body and counters. Records and content own I/O. | No new acquisition or finalizer; ephemeral arrays and references are discarded on completion or interruption. |
| `listFiles.tree`, installed-entry iteration, and history's blob/command callbacks capture the current repo, query, and yielded Git/filesystem/path services | One evaluation of the corresponding view. The sets for listing and filtering are per call, not retained tables. | Git and platform services continue to own their resources and finalizers. Views register none; no reload state. |
| Diff tool callback captures its input and actor; the coverage transition remains at the read-tool door | One door request. Coverage still owns selection accounting, offsets and receipt writes. | The door retains its existing lifetime and commit rules; views do not gain write authority. |

The presentation budget leaves room below OpenCode's tool-result preview cutoff (2,000 lines or 50 KiB). It counts charged lines and their UTF-8 bytes plus a line terminator, not all text in the final tool reply. A first region can overdraw it to make progress; continuation and other framing are not fully charged.
