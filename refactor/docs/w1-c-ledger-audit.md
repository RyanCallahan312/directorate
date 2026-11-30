# Host edge comment ledger audit

Reassessed all 121 original W1-c blocks at `sem-base`, not just the removed text or the prior resolution reasons. The governing classification and admission rules are the semantic refactor plan §3.2 and §4.0, the [ledger rules](../ledger/README.md), and the [property matrix](../properties.md). The machine-readable decisions, reasons, and exact witnesses are in [W1-c.json](../ledger/resolutions/W1-c.json).

| Original file         |  Mode | Branch | Property | Protocol | Discard |
| --------------------- | ----: | -----: | -------: | -------: | ------: |
| `command.ts`          |     1 |      1 |        2 |        1 |       0 |
| `error.ts`            |     0 |      0 |        1 |        0 |       2 |
| `git.ts`              |     0 |      5 |        8 |        3 |      18 |
| `hash.ts`             |     0 |      0 |        1 |        0 |       0 |
| `host-id.ts`          |     0 |      0 |        0 |        1 |       4 |
| `host-record.ts`      |     3 |      4 |        1 |        3 |       5 |
| `host.ts`             |     0 |      0 |        0 |        0 |       1 |
| `process-identity.ts` |     0 |      0 |        1 |        1 |       1 |
| `stored.ts`           |     0 |      0 |        2 |        1 |       2 |
| `tool.ts`             |     1 |      1 |        5 |        6 |       9 |
| `worktree.ts`         |     2 |      1 |        7 |        1 |      15 |
| **Total**             | **7** | **12** |   **28** |   **17** |  **57** |

No comment remains open in W1-c. Value and branch facts whose declarations are unchanged from `sem-base` are reviewed discards, not new transfers. For example, `EntryModeSchema` enumerates the Git entry kinds and `GIT_MODES` already names their mode values, including `100644` for absence. The missing executable does have a new tagged branch, `ChildExecutableNotFound`. The execute-bit claim is tested rather than copied into prose: each of the three bits is independently decisive, and a write bit is not.

The 17 protocol rows cover boundaries, including OpenCode ownership of process, session and tool invocation, Station admission and the shared hook deadline, Git/gh compatibility, and shared storage fields. The local Git parser, worktree classification, tool policy, and host outcome guards no longer cite the long protocol paragraphs. Three distinctions matter:

- The old ref-resolution comment read as an unconditional empty-tree fallback. `revParse` never does that; the empty tree is for unborn `HEAD` and parentless commits.
- The adapter passes the registered action and seal/files to the host permission assertion before execution. It does not implement a separate role guard.
- The turn reader selects `idle` messages in input order, including an interrupted `idle` marker. It does not sort or inspect an interruption reason. In OpenCode's `SessionMessage.Idle` contract, shutdown writes no idle marker because the resumed execution continues the same turn; this is not a separate filter in Directorate.

## Guard admission

The pinned test-and-ledger revision is `85c01eab7a135c29d8e5afcf9b1960e70e10ea8a` (tree `fbb45260a5391484995128d9c81fcc56e4332619`). Its diff from `e3e5c888` changes only the W1-c ledger and three existing package test files. This audit is documentation only.

The proof runner archives the exact `sem-base` commit `e6e803f37e77c69426cb72983c4c773f323b34c8` (tree `628320b061c9ac71bf32e2bc54eae70c97af4822`) and the exact candidate. It copies only `git-listing.test.ts`, `host-activity.test.ts` and `platform-git.test.ts` to the baseline. It does not overlay production on either positive tree. It runs each listed test title separately on both trees, then changes exactly one matching baseline source site per negative, verifies the specific test and expected failure, and restores the site. The manifest in the runner records all titles, exact edits and observed failure markers. Cases are fixed, not generated; the timing guards use the virtual clock.

**Result:** 29 named guards passed on each tree; all 51 matched negatives failed their intended guard. The proof-only local ref `sem/host-ledger-proof` (`98ed6d150dc875b820b088ab7c355af0f9ee71bd`) retains `refactor/proofs/w1-c-ledger/{prove.py,results.tap.txt,ownership-delta.mjs}`. Do not merge that ref. To reproduce, set `scratch` to a fresh writable directory outside the checkout and run from the repository root:

```sh
git show sem/host-ledger-proof:refactor/proofs/w1-c-ledger/prove.py > "$scratch/prove.py"
python3 "$scratch/prove.py" 85c01eab7a135c29d8e5afcf9b1960e70e10ea8a "$scratch/runs"
git show sem/host-ledger-proof:refactor/proofs/w1-c-ledger/ownership-delta.mjs > "$scratch/ownership-delta.mjs"
node "$scratch/ownership-delta.mjs"
```

## Checks and handoff

- `bun run --cwd packages/opencode-directorate typecheck`
- `bun run --cwd packages/opencode-directorate test:file test/{git-listing,host-activity,platform-git}.test.ts` — 35 passing.
- `bun run lint packages/opencode-directorate/test/{git-listing,host-activity,platform-git}.test.ts refactor/ledger/resolutions/W1-c.json refactor/docs/w1-c-ledger-audit.md` and `git diff --check e3e5c888`
- `node tools/refactor/ledger.ts --check` — all 121 W1-c rows resolve; the root totals also include the other lanes.
- `node tools/refactor/ownership.ts --check` — blocked at the pre-existing `28-plugin-activation.mmd` citation for `export const Gate = Context.Reference`; this task does not edit the shared chart or ownership manifest. The exact ownership blob is unchanged (`cd7d2b521becc4bd278e8892a3ab3514c3931562`), and the dependency closure computed using the ownership import index is unchanged across 405 modules (`60cfdcd02ae265492e366def9415725d601b48c2c970dd6450d1e05d6db0af7d`).

## Cutover reconciliation

The cutover audit is a direct child of `21254b3e28ea687957f040c7754a65517d0b8933` (tree `eca991b99a07f659d08e394ffb4550e390976dc6`). It preserves that tree's production source, public exports, layouts, charts, ownership and budgets. The standalone admission above remains pinned on the original repair. On the cutover, the changed fixtures use the real narrow Git service layers; the tool-name guard uses the already-migrated `ReviewDoor` fixture. Only ten witness digests change from `0e25fc5`; the 121 IDs, titles, reasons and destinations remain intact.

The exact pre-ledger comparison against `sem-base` used seed `20261130` and found zero differences in 10,000 cases each for child execution, host activity, Git, tools and Worktree. Those results still cover the byte-identical production sources; they are not a newly executed 50,000-case comparison on the ledger commit. The cutover rerun uses the old-entry drivers for preservation on `sem-base` and the real migrated fixtures on the candidate, with candidate mutants for the changed guards.

For any further move, integrate by row ID, not by replaying obsolete `protocol` rows or overwriting test migrations:

1. In `git-listing.test.ts`, layer `GitListing` and `GitHistory` via the prepared `gitLayer`; feed the new hidden-listing guard through `GitListing`. In `platform-git.test.ts`, use `GitCommands` for the exit-policy guard and `GitHistory` for the merge-base guard, preserving the exact fixture outputs and result assertions. Keep the child, PID, Worktree and host observations intact; when retiring an alias such as `turns`, target the actual declaration (`hostIdleMessages`) rather than reimplementing its behavior in the test.
2. Move witnesses with their declaring code. An unchanged, unique `{digest,name}` remains valid on a pure move. For a changed name or body, read the original block (`node tools/refactor/ledger.ts --inspect <id>`), validate the same meaning at its new owner, and generate its replacement proof with `node tools/refactor/ledger.ts --proof <destination> <new-path> '<exact-name>' [line]`. Keep the same row ID and destination when the meaning is unchanged. Do not retarget to a forwarding method or the platform barrel. Re-pin any collision proof that names the old `path`.
3. Recheck the moved titles and assertions, run the focused tests and both fingerprints on the assembled tree. Behavioral admission still refers to the pinned baseline drivers, not to a new baseline compiled against retired APIs. Record the new candidate run separately.

The following are the ten re-pinned rows:

| Witness | Same row IDs to re-pin |
| --- | --- |
| Exit 128 and raw stdout | `A1-2159f4d6d6ed4907`, `A1-3c545ae3dc27fcfe`, `A1-b193f26e0d0441b3` |
| Merge-base labels and refusal | `A1-f0231d017897681d`, `A1-0ff400dd41b8589b` |
| Hidden listing and sparse absence | `A1-3fe5015d6682dcdc`, `A1-58e766187bcaf95d` |
| Combined fallback and split deadline | `A1-26fa359b070ea51d`, `A1-9a8e2e4da20e1a3e` |
| Door receives the registered tool name | `A1-54886623b3b66b33` |
