# W1-e target resolution and freshness (W1e-09 / P4)

The proof commit is `5f102e1cfb37e3247c29708454311fab1b172f37`, on top of the requested pin `aa734c46ce20b8883800b2505e7ff9f3eef6c221`. Its original resolver still runs from `seal/ends.ts`; the proof calls the candidate modules separately. Its only difference from the original `sem-base` resolver is the already-admitted `Duration` conversion. The next commit switches the existing exports and retires the old implementation and the temporary proof.

With the frozen dependencies installed, replay from the proof commit:

```sh
pkg=packages/opencode-directorate
ENDS_BASELINE_TWIN=1 node --test --test-timeout=60000 --test-name-pattern='^W1-e ' "$pkg/test/seal-units.test.ts"
node --test --test-timeout=60000 --test-name-pattern='^W1-e ' "$pkg/test/seal-units.test.ts"
```

Both runs passed. The fixed seed `29966` supplies 10,000 inputs to both independently implemented resolvers. The comparison checks resolved property presence and order, descriptions and repinning, error names and exact messages, freshness fields, ordered Git/Worktree calls and arguments, and the exact digest input bytes with the real SHA-256 implementation. Git and worktree replies are controlled; the pending PR lookup is driven by `TestClock` at one millisecond before and at the deadline, for the default and 125 ms.

One-sided mutations below were applied independently, to the replacement only, and restored after each run. Each run failed on an assertion rather than a setup error:

| Mutant | Replacement edit | First mismatch |
| --- | --- | --- |
| `head-unavailable-is-error` | `freshness.ts`: return `baseUnavailable` for an unfetched head | PR input 4 |
| `always-use-pinned-base` | `freshness.ts`: return `pinnedBase` even when a tip moved and the base is unavailable | PR input 22 |
| `never-use-pinned-base` | `freshness.ts`: return `baseUnavailable` even when both tips match | PR input 16 |
| `timeout-one-second-early` | `freshness.ts`: substitute `Duration.seconds(19)` for the default duration | Before-deadline pending assertion |
| `hash-only-head` | `resolved-ends.ts`: omit `${this.baseSha}:` from the `commit:` seed | Input 1, fixed commit freshness |
| `auto-missing-default-omit-local-advice` | `target-resolution.ts`: remove ` Or use local scope to review only uncommitted changes.` | Auto input 54 |

Final focused run: `bun run --cwd packages/opencode-directorate test:file test/seal-units.test.ts test/review-targets.test.ts test/review-refresh.test.ts`. Full lane check: `SEM_LANE=1 bun run check`. Neither target nor seal wire shape changed. No control edits pin `seal/ends.ts`; `bun run controls --applies` checked all 95.

## W1-c assembly points

Do not carry the W1-c edits to the old `seal/ends.ts` body into this unit; retain the export entry. Translate the calls against W1-c's narrow services (as shown by its `1eb4fb4e14d03a5e685784a33968f1760ace8587` candidate):

- `target-resolution.ts`: `defaultBranchForAuto`, `worktreeHead`, `autoEnds`'s head/merge-base calls, `prMergeBase`, `commitEnds`, and `rangeEnds` use `GitHistory`; in `autoEnds` use `GitListing.changedNames` and `GitCommands.hasCommit` / `.run`; `prEnds` uses `GitHub.pr`.
- `freshness.ts`: derive `PullRequestObservation` from `(typeof GitHub.Service)["pr"]` and use `GitHub.pr` in `currentPullRequest`. `prMergeBase` already funnels through the shared history call. The returned metadata (including both fetch flags) and `PullRequest` type stay unchanged.
- `resolved-ends.ts`: W1-c keeps `Worktree.fingerprint(repo, base, scope)` and `sha256` exported by `platform/platform.ts`. No call or argument migration here. The worktree service's own dependencies change in W1-c; the fingerprint still uses the supplied pinned base.
