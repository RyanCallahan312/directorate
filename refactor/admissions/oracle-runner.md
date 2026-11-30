# Differential oracle runner

`node tools/oracle.ts --ci` uses two fixed scripts: filing replay and held Ship submission. `--base-base --deep` generates 2,000 unique executable scripts, prints the seed, and requires both fresh children to finish the whole batch. Add `--seed N` to repeat that corpus. A difference row contains the exact request and the first differing observation; save the row or its `request` field and run `node tools/oracle.ts --replay FILE`. Add `--base-base` to repeat a pristine comparison or `--only ID` for an original or purpose-built mutant.

## Fixed filing replay

`node tools/oracle.ts --admit --only fresh-on-replay` passed an isolated base/base comparison and the same script after a stateful predecessor on one side. It caught the exact `noticeId` edit that returns `SessionMessage.ID.create()` instead of the derived ID, on `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`). Both children finished script `7cc9d0dcf12ddbfadc4ffe8958397cb22683d78a419212a70cc63eb9bdc52a1c`.

At step 9, the candidate failed “filing replay requires two raw attempts with the same ID and one admission.” For seal `directorate-20260101000000-c0c0c0` at `2026-01-01T00:00:00.000Z`, base attempted `msg_b76daa800001pbHBJnQZD8kspC` twice and the host admitted it once. The mutant attempted `msg_22af4f8c50011ty1no6wFy1WOz` and `msg_22af4f90c001mswP4tsW1RAatc`; the host admitted both. These are the completed raw attempts, not inferred from the final inbox. This purpose-built result is separate from the original-catalog campaign.

## CI cost

After the outer `bun install --frozen-lockfile`, three sequential complete `node tools/oracle.ts --ci` trials under isolated HOME/XDG used the explicitly shared Bun cache. Each checked out and separately installed `sem-base`, ran both scripts in fresh children, then unregistered and deleted the baseline worktree before reporting equality. Node 24.11.0, Bun 1.3.14, macOS arm64.

| Run |  Setup | Child pair and comparison | Baseline cleanup | Whole command |
| --- | -----: | ------------------------: | ---------------: | ------------: |
| 1   | 1.19 s |                    0.72 s |           1.82 s |    **3.74 s** |
| 2   | 1.92 s |                    3.35 s |           8.35 s |   **13.64 s** |
| 3   | 3.11 s |                    1.80 s |           8.26 s |   **13.19 s** |

Both scripts fit in five seconds in the fastest complete trial, not reliably under concurrent load. Cleanup dominates the slow trials; dropping one script would not recover the target. Run the stage apart from the heavy parallel stages and time it there before changing the corpus. The target is not a wall-clock assertion. An empty-cache feasibility run with one full mandatory witness took **9.83 s** including setup and cleanup, before comparison admission; materialization and the nested frozen install alone took **5.32 s**. Keep the warmed package cache, not any script-result cache.
