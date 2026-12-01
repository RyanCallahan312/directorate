# Review observation

## Observer routing and lifetime

Each `ReviewObservation.observe` stream owns one Observer actor and its sink. The grant is read-only: it exposes observation, not Review writes or a writer door. The first lookup follows a running local writer's committed snapshots or a remote holder through the store. If there is no holder, it attempts local adoption immediately. Checking that the claim is unheld and opening the Office watch are separate operations. A writer that wins that gap can still receive the ordinary Pump handover request; the Observer does not request handover on its local or remote following branches.

The Bureau creates one activation-local `reading` set, separate from the Observer state and the process-wide writer claim. Adoption marks the review; hydration consumes the mark and starts quiet, and the first snapshot or stream cleanup also removes it if present. This suppresses immediate startup work, not the Review's later watch or commands. The adopted Review can outlive the observing stream.

A moved stretch locates again; an over stretch ends the Observer and closes its sink. If a later lookup finds no holder, the Observer waits one second. A bulletin during grace causes another lookup; otherwise grace expires into an adoption attempt. The stream's desk binds lookup, local following, remote following, adoption, announcement wait and sink close to this observation.

At `sem-base` the remote branch wrote its holder token into root context; locating a local writer or ending did not explicitly clear it, and only remote invoke read it. Now root context is empty. Only entering `following.remote` receives the located claim holder as state input and passes it to the remote invoke; leaving the state drops that input.

## Observer readback and termination

A remote stretch subscribes to the review-key bulletin before its first read, then tracks the stored seal and version together. A bulletin or the next drain/deadline boundary on the Effect clock wakes it; there is no separate disk polling. On wake it compares the holder token and checks for a running local writer before any reread. If custody moved or a writer runs locally, the stretch ends and the Observer locates again. The initial read does not revalidate a holder that might have moved between lookup and subscription.

Unchanged store versions can reuse the same seal object. The stream emits that same object again at a new phase; it suppresses repeated object identity at the same phase, not equal-by-value reads after a holder change. Bulletins can coalesce, so this is not a journal of every intervening commit. A reported seal is emitted and ends the stream. A failed read fails the sink instead of masquerading as movement or clean completion.

## Preservation witnesses

The four fixed schedules in `test/review-observe-handover.test.ts` each pass once on `sem-base` and on the Observer recipient. The old driver uses `Sessions` and `Claims`; the new driver uses `ReviewObservation` and the split claim/bulletin fixtures. The assertions and schedules are the same. Run with `bun run --cwd packages/opencode-directorate test:file --test-name-pattern='<title>' test/review-observe-handover.test.ts` on the corresponding tree.

| Original Bureau line | Single matched baseline mutation | Observable failure |
| --- | --- | --- |
| 285 | Opening unheld goes to grace instead of adoption. | First seal arrives only after advancing the clock. |
| 293 | Unheld after a move adopts instead of waiting. | Local seal arrives before grace expires. |
| 1162 | An existing successor does not break the old remote stretch. | The next phase emits the first holder's cached seal instead of rereading for the successor's bulletin. |
| 1251 | Identity-only deduplication ignores changes in phase. | The reported commit is seen before any phase-only drain emission. |
