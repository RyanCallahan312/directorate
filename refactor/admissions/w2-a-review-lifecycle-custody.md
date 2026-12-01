# Review lifecycle and custody preservation

The preservation tests use the actual `sem-base` machine and capture implementation (`e6e803f37e77c69426cb72983c4c773f323b34c8`) in an isolated source archive. The split candidate uses the same installed dependencies and fixtures. Reusable matched mutations change one exact source anchor via a Node `registerHooks` load wrapper; the unmutated source archive stays unchanged.

| Property | Positive | Matched failure |
| --- | --- | --- |
| Drift retry preserves the fresh reservation | Initial capture signs one version; before it finishes, an edit and a one-minute clock jump make it retry. Both resulting time fields and the ID prefix use the initial timestamp. | Recalculate the window on retry → “the second attempt uses the reserved start.” |
| Refresh rechecks equality after capture | The first refresh sees a different fingerprint, but the held capture restores the original content and retries; it returns the original Seal and Ledger by identity, with no changed/read/reopened lists. | Remove the captured equality branch → “matching captured bytes are not a new generation.” |
| Recheck keeps the worktree base | The previous review and the current HEAD differ; the existing real recheck fixture keeps the original base and records the current HEAD. | Use current HEAD as base → “committing the fixes is not a new change.” |
| Wake admission uses an inclusive sample and no finite default for absent time | With absent admission, even the lower finite extreme does not count. One millisecond before and exactly at the committed admission count, one after does not. The baseline uses its original epoch getter, the candidate its named predicate. | Exclusive equality → “the recorded millisecond itself counts”; absent-as-zero → wrong result for the lower finite extreme. |

Logs: `$TMPDIR/opencode/w2-a-lifecycle-new-{baseline,candidate}.log`, `w2-a-lifecycle-red-*.log`, `w2-a-recheck-use-head-as-base.log`, `w2-a-custody-{baseline,strict-boundary,absent-as-zero}.log`, `w2-a-lifecycle-custody-typecheck.log`, and `w2-a-lifecycle-custody-focused.log` (42 tests). The ledger check and all 95 control anchors passed in the independent candidate. `I4` still points at the unchanged ordered ship-stamp transition.

`lifecycle.ts` keeps the established exports; capture, refresh, recheck, and their common evidence have separate modules. No stored schema or host spelling changes. The internal custody names `started` and `woken` collide with Ship's distinct exports, so this cut pairs with W2-b changing its `woken` calls to `recordWakeAdmitted`. The old wake-time getter remains until W2-b switches the numeric comparison to `admittedAtOrAfter`, keeping its independent `admitted` guard.
