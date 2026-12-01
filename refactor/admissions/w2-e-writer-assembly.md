# Ship writer assembly

The parent is `7bd31c0`, the untouched 40-row command/storage patch applied to `26a513d`. The command parser and tracker are outside this follow-up. The source, commands, and logs are pinned by `${TMPDIR%/}/opencode/sem-w2e-writer-followup.path`.

`guardWrites` owns the existing process-wide `ship` permit, registration before detaching, finalizer completion, and the bounded join. A caller can still receive `StorageUnanswered` with the exact ten-second message before the detached step finishes. Claim closure still joins the tracker's current set. No activation layer, lock family, or table was added.

`shipRecordWrites` owns one activation-local counter and the one physical `ship:` set that advances it after success. Ordinary and linked writes keep an existing same-plan render. Applied render calls the same physical set; false, already-rendered, stale-plan and missing-record reads do not set or mint. Unlink without a ship only removes the intent; linking with a ship sets it before removing the intent. The public writer still exposes domain operations only.

## §4.5 contrast

Run `node "$out/writer-contrast.mjs" <checkout>` against each pin and compare the complete JSON observations. The driver uses the actual Ship reader/writer, Mailroom detachment, process permit and tracker. Only the Host KV is replaced by an observable store. The 500 deterministic schedules count 20 actual read/write operations apiece; the detached completion checks are additional, not counted. Alternating sessions and commit/link order forces a second session to finish while the first session's set is held. The script compares operation construction and effect execution traces, receipt order, failed set/no mint, persisted bytes, and final state hash. Stored steps alternate empty and LF-plus-colon fingerprints. These schedules are not an exhaustive concurrency oracle. The existing 10,000-schedule tracker proof is reused unchanged.

## Guards and installed readers

`verify.zsh` runs KRENDER, D10, F5, F3a, and W4 by their existing IDs. KRENDER now skips only render's sequence increment by calling the physical set directly in its mutation. A separate pair of runs uses the enhanced write-number test on both writer bodies; matched single-site edits force an already-rendered write, settle a linked intent before setting the ship, or leave an unlinked intent behind. A detached-join negative discards the tracker join and is checked with a held real write. The existing claim/lease and Set identity tests supplement those schedules.

The installed wire verification uses `266bbc9`'s exact case overlay once in a separate checkout and requires the nested `codecs preserve wire bytes in both directions` test to execute for **each** previous pin. Exit zero alone is not evidence: a child-only name filter on the first command/storage rerun found no nested codec tests. This follow-up runs the existing suites unfiltered and does not alter frozen fixture bytes. Its typecheck uses the owner's existing `69095e5` fixture correction in the verification checkout only. The 40 ledger IDs and proof bodies remain unchanged.
