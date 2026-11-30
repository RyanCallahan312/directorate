# §4.0 · W1-a permits, drain custody, and native inspection

Scope: audit rows 2, 7, 12, 13, 14, and 97 only. This is an admission receipt, not the exported ledger.

| Audit row / ID | Resolution | Executable witness |
| --- | --- | --- |
| 2 `A1-d1355bb453efb3c2` | `property`: Closing fences new work and drains both registered families. Each admitted writer keeps the same claim until its own commit; after Review commits and releases, Binding still owns its claim and close still waits. Both drain (yield) and stop, and neither claim remains. | `test/mailroom.test.ts` — `closing an activation fences new commands and drains both families before releasing their claims` |
| 7 `A1-b557aea942c761d5` | `property`: A local same-key waiter cannot enter the held body. A different key on that lock and the same key on a separately constructed local lock can enter while it is held. | `test/keyed-lock.test.ts` — `one start at a time per session; other sessions do not wait` |
| 12 `A1-a5fef8d6f341b749` | `property`: Two independently evaluated module copies share one process-wide chain for the same family/key. A different key or family proceeds; a third arrival stays queued through the second arrival's held body, not just through the original holder. | `test/keyed-lock.test.ts` — `a process lock is shared by two activations and by two module copies: one holder per key, FIFO, others free` |
| 13 `A1-289b34338e3aff65` | `property`: A process-permit body cannot enter before its predecessor leaves, including when the predecessor is from the other module copy. Both held cuts are checked. | Same shared-chain witness as row 12. |
| 14 `A1-76af144bbf753c6d` | `property`: The middle fiber is interrupted after its successor has already queued. Only the middle registration leaves; its successor still cannot run before the holder leaves, and the interrupted body never runs. | `test/keyed-lock.test.ts` — `a process lock's waiter interrupted in line passes its turn on without letting the next in early` |
| 97 `A1-63e07d3fb432da1e` | `property`: First use installs a fixed `inspect@1` data property before the other copy imports. The object retains identity after import, overlap, and old-epoch removal; the exact successor thunk remains registered. | `test/reload-overlap.test.ts` — `mixed-revision reload: candidate first`, via `test/overlap/run.ts`; the opposite order also runs. |

The scoped ledger check accepted these six `property` fingerprints (paths are under `packages/opencode-directorate/`):

| Row    | Witness digest                                                     |
| ------ | ------------------------------------------------------------------ |
| 2      | `088d27932b7f7c99637416fc078304051f37217d1db1608247f3615c6ed02191` |
| 7      | `8957632db97fb3380b3b06e28c001ffe86aea7791955ee7dd16a58b77816326d` |
| 12, 13 | `ef8dff7f1ea0a74b430d95731b711b1031a27533184a534162f86295ea68a0b3` |
| 14     | `0880dff0b6836c07b6fae53a6c0202e8edc54adb2216d667006edf5b196bebb5` |
| 97     | `d65dce6e2450d2387a190a8751f5407383af8b90adabc1e0fbb696746b245309` |

## Replay and scope

- Baseline: `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`), package `src` tree `a4bf0aded1c67dd2f1e27575f329c35b66b5314d`. Use the original Mailroom `office` / `Claims.layer` and original `keyed-lock.ts` module boundary for the same assertions. The baseline overlap harness/worker and revision loader come from `ad7708e1b35cdc965103b0f2281178b6bc871964` with this receipt's test changes overlaid; both copies use `sem-base` production.
- Candidate: source from `7a80735f6abe6a56ba34db1de3ae89ccc811f268`, package `src` tree `ef21db82e344b8fb3e0a41f674a5ef91a26d4c81`. Both overlap orders pair that source with archived `sem-base`. Stored fixtures in both trees: `b029128b0641f2fba867e630b60c850c8ce3fd4b`.
- The overlap test builds on [existing overlap admission](overlap.md), including its queued native permits and per-epoch removal. `refs/sem-evidence/native-recovery-inspection` independently observes a busy successor's live probe after old close; this receipt does not re-run or replace those Review-specific recovery probes.
- Install in each checkout with `bun install --frozen-lockfile`. Run the focused tests with `/usr/bin/lockf -ks "$TMPDIR/opencode/sem-exclusive.lock" env SEM_LANE=1`, `DIRECTORATE_OVERLAP_REFERENCE=refs/tags/sem-base`, and `bun run --cwd packages/opencode-directorate test:file --test-reporter=tap --test-name-pattern='<witness title or prefix>' test/<file>`. For each negative, apply only the named edit to the scratch `sem-base` source and restore the original bytes afterward; the overlap reference is untouched.

Final locked replay (Node 24.11.0, Bun 1.3.14): **6/6 passed** on unchanged `sem-base`, **6/6 passed** on the candidate, and **12/12 one-site controls failed at assertions** on the scratch baseline. No candidate behavior difference was observed in these cuts. The first temporary install failures and the earlier timeout on the undrained caller are excluded; the final witness checks both yields before joining that caller. No test timeout was changed.

## Scratch control edits

The paths below are relative to `packages/opencode-directorate/src/platform/` in `sem-base`.

| Row | One-site edit |
| --- | --- |
| 2 | `mailroom.ts`: drain `drains.slice(0, 1)` instead of `drains`; separately, insert `yield* claims.releaseAll(epoch);` after `yield* fence;` before the detached finishing fiber. |
| 7 | `keyed-lock.ts`: in `makeEntry`, change `Semaphore.makeUnsafe(1)` to `Semaphore.makeUnsafe(2)`. |
| 12 | `keyed-lock.ts`: replace the `shared` initializer with `((table) => () => table)(freshTable())`, making it copy-local. Separately, change ``const at = `${prefix}${key}`;`` to `const at = key;`, or make `table.tails.set(at, tail)` conditional on `!table.tails.has(at)`. |
| 13 | `keyed-lock.ts`: replace the permit use callback `({ ahead }) => Effect.promise(() => ahead).pipe(Effect.andThen(body))` with `() => body`. |
| 14 | `keyed-lock.ts`: change `await ahead;` in the tail to `await Promise.resolve();`. |
| 97 | `mailroom.ts`: add `writable: true` to the inspection slot descriptor; separately, rename the candidate copy's `inspect@1` symbol key to `inspect@2` (reference-first order). For cleanup, replace `inspection().settled.delete(epoch);` with `inspection().settled.clear();`, or guard that delete with `inspection().settled.keys().next().value !== epoch` to retain the oldest probe. All but the symbol split run candidate-first. |

| Control | Observed discriminant (all exit 1) |
| --- | --- |
| Omit Binding drain | `both families drained their writers`: only Review flushed. |
| Release at fence | `held review keeps its claim after fence`: no holder instead of the original holder. |
| Two local permits | `same local key alone waits`: `a2` entered before `a1` left. |
| Copy-local process table | `only the shared family/key waits`: the other copy's `second` body entered early. |
| Family collision | Same assertion: `other family` did not enter. |
| Do not enqueue the intermediate tail | `later arrival waits for the second holder`: `last` entered while the second holder remained held. |
| Bypass process permit | `only the shared family/key waits`: `second` and `last` both entered early. |
| Skip predecessor on cancellation | `the successor still waits for the holder`: `third` had already entered. |
| Writable inspection slot | `inspect@1 install flags`: `[true, false, false]` instead of `[false, false, false]`. |
| Split inspection slot | `inspection sees both active probes`: one probe instead of two. |
| Clear all probes | Exact successor-only epoch set assertion: `[]` instead of `[successorEpoch]`. |
| Retain oldest probe | `old close left only the successor's inspection probe`: old epoch still present at the bounded turn assertion. |

Raw TAP and the command driver are in the sibling scratch directory `sem-witness-permits-custody-scratch`. No whole-repository gate or previous-release overlap replay was run for this receipt.
