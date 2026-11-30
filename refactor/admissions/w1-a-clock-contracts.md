# W1-a deadline witness admission

Scope: rows 16, 18, 19, 21, 55, 77, and 82 of the [ledger audit](../docs/w1-a-ledger-audit.md). The original blocks are in [the baseline inventory](../ledger/baseline.json). This receipt does not change the active resolutions.

## What the checks distinguish

Paths below are relative to `packages/opencode-directorate/`.

- **16, 19, 55 — distinct clocks.** In `test/mailroom.test.ts:758`, the outer hook spends six seconds on its first wait; an entered nested wait is still pending at 9,999 ms and returns the safe result at 10,000 ms, not 16,000 ms. In `:827`, two real asks start at outer-hook time 6,000 ms, behind the same busy writer. Both are pending at the outer cutoff; the explicit `HOOK_DEADLINE` channel fails at 16,000 ms and the default channel at 126,000 ms, each pending one millisecond earlier. Neither expired command writes after release. The arbitrary explicit 1,000 ms channel in `:1413` also rules out treating every explicit channel as the hook channel. The host-event cutoff is already guarded by W5 (`test/tap-shares.test.ts`). This does not claim that Ship's direct delivery uses the channel deadline: `src/workflow/ship/office.ts` `deliver` uses `beforeHookDeadline` for its waits; `src/workflow/ship/logic.ts` configures its hook/reply slots separately.
- **18, 21 — typed fallback.** The nested test records the actual `HookDeadlinePassed` with `waited: "the second wait"`, then asserts the supplied safe value and captures the warning containing the wait, `10s` and `instead`. The same wrapping path propagates the identical ordinary `Refused` value without an additional warning. Candidate owner: `src/platform/hook-deadline.ts` (`asHook`, `beforeHookDeadline`, `pastHookDeadline`).
- **77 — three independently capped joins.** The new test at `test/mailroom.test.ts:1278` exercises `src/platform/pump/runtime.ts` `awaitHandover`, not the Layer closer. At the first 30-second boundary the contender is pending and the incumbent is unchanged. Just before the second boundary the contender is still pending; exactly at the second it gets `ClaimContested` for the same holder, before its 120-second ask cap. The writer is still the sole hydration and its write is still held. After release a later ask sees the committed value. Reuse W4 and D3 for `src/platform/mailroom.ts` `closeActivation`: the exact close cap and the real Ship's claim and server lease are guarded by `test/ship-landed.test.ts`; D3 independently detects confiscating claims at timeout. Reuse Q7 for the Station boot's separate wait for stand-down (`src/platform/station/boot-effect.ts`, `test/station-tap.test.ts`); timeout refuses tools and retries boot, rather than stopping the writer. W4, D3, Q7, and W5 have recorded one-sided failures in [`test/controls/RESULTS.md`](../../packages/opencode-directorate/test/controls/RESULTS.md); [W1-b](../docs/w1-b.md) also records the re-pinned Q7.
- **82 — caller timeout is not writer timeout.** At `test/mailroom.test.ts:1413` a real ask is pending at 999 ms; at 1,000 ms it has failed with exact `AskTimedOut` for the admitted key and request. The writer has recorded that request's cancel and the held write has not landed. Releasing it lets the next ask read the committed value. Candidate path: `src/platform/mailroom/command-paths.ts` `ask` → `src/platform/mailroom/keyed-actor-family.ts` `withDeadline` → `src/platform/pump/submit.ts` interruption → `src/platform/pump/runtime.ts` `cancelCommand`.

## §4.0 replay

The four new/strengthened test declarations passed on untouched `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`) and the unchanged candidate source at `7a80735f6abe6a56ba34db1de3ae89ccc811f268` (4/4 each). The baseline archive had only the test overlay: identical declaration bodies, with the moved hook imports returned to `src/platform/mailroom.ts` and the baseline's local toy/Claims fixture left in place. Both installs used their frozen lockfiles. On the candidate, the entire Mailroom suite passed (32/32), and the existing W4, Q7 and W5 guards passed (3/3).

```sh
SEM_LANE=1 bun run --cwd packages/opencode-directorate test:file \
  --test-concurrency=1 \
  --test-name-pattern '^(the nested hook wait shares the outer cutoff|a configured hook command and a default command|two capped handover waits leave custody|an ask cancels at its channel deadline)' \
  test/mailroom.test.ts
```

Each mutation below was applied alone to baseline `src/platform/mailroom.ts`, ran only its matched declaration, and was restored. Each exited 1 with one failed test and no timeout or loader failure. The archive, exact test overlay and eight mutant patches, and logs are retained in OpenCode scratch `w1a-clock-admission.xNkkPi`.

| Baseline-only edit | Discriminating assertion |
| --- | --- |
| Remove the existing-cutoff branch in `asHook` | At 10,000 ms the outer cutoff has moved: the nested waiter is still pending. |
| Set `HOOK_DEADLINE` to 20 seconds | The queued hook ask has not answered at its required 10-second channel budget. |
| Recover all typed failures instead of only `HookDeadlinePassed` | A normal failure is not a safe fallback: `Refused` was swallowed. |
| Change the fallback's warning to info | The warning naming the wait and the safe alternative is missing. |
| Ignore the explicit channel argument and always pass `TOOL_DEADLINE` | The queued hook ask has not answered at 10 seconds. |
| Default `channel` to `HOOK_DEADLINE` | The ordinary ask is no longer pending immediately before its 120-second cutoff. |
| Change only the contested writer handover join to 31 seconds | At 60,000 ms the contender is still pending rather than reporting `ClaimContested`. |
| Remove `actor.send(spec.cancel(id))` while leaving Pump cancellation intact | The timed-out caller and later write are unchanged, but the writer did not hear cancel for the admitted request. |

## Ready resolutions

Proof path for all entries: `packages/opencode-directorate/test/mailroom.test.ts`. The table supplies the resolution destination, exact witness name and digest. The reused controls above supplement, rather than substitute for, these new fingerprints.

| Audit row and ID | Destination | Exact witness name | Digest |
| --- | --- | --- | --- |
| 16 `A1-a3b24011efe839b9` | property | a configured hook command and a default command spend different budgets in the same FIFO | `8a2ada275a800e7b9ea27968a7c878fd8af51b84ef4b5f38af42435f71920380` |
| 18 `A1-4e4908692e88339c` | property | the nested hook wait shares the outer cutoff and only a typed cut warns and falls back | `6e3f79fbb1e9cf9be9171b141774f89e1c43b17ea4070b946cf6624eab80f713` |
| 19 `A1-8fb8280b870246bb` | property | the nested hook wait shares the outer cutoff and only a typed cut warns and falls back | `6e3f79fbb1e9cf9be9171b141774f89e1c43b17ea4070b946cf6624eab80f713` |
| 21 `A1-da6a222679ba712f` | property | the nested hook wait shares the outer cutoff and only a typed cut warns and falls back | `6e3f79fbb1e9cf9be9171b141774f89e1c43b17ea4070b946cf6624eab80f713` |
| 55 `A1-d5af4d2ea7babf66` | property | a configured hook command and a default command spend different budgets in the same FIFO | `8a2ada275a800e7b9ea27968a7c878fd8af51b84ef4b5f38af42435f71920380` |
| 77 `A1-acc694db77707516` | property | two capped handover waits leave custody with the writer still committing | `e71689a3bc4860a447287bfb5384394d02d637f775d2a63b5ee7c4b5e3e5e6c2` |
| 82 `A1-877806bb4306f780` | property | an ask cancels at its channel deadline without stopping the admitted commit | `fb2927191a6b9210a0fb72d116baae6326def961db13b56ca94d168a2b6e6df5` |

Resolution reasons:

- `A1-a3b24011efe839b9`: The FIFO ask gets ten seconds from submission, independent of the outer hook's absolute ten-second cutoff, which the nested-hook test exercises.
- `A1-4e4908692e88339c`: A wait cut short produces the named typed failure; that failure selects the safe answer instead of the original body's result.
- `A1-8fb8280b870246bb`: After spending six seconds in the outer hook, the nested wait receives only the remaining four seconds.
- `A1-da6a222679ba712f`: Only `HookDeadlinePassed` logs the wait and safe alternative and returns the fallback; the unrelated failure propagates unchanged.
- `A1-d5af4d2ea7babf66`: Default and explicit channels spend their own 120-second and 10-second budgets in the same FIFO.
- `A1-acc694db77707516`: The contender's join is capped without taking custody from a committing holder; W4/D3 and Q7 separately guard the closer and the Station boot.
- `A1-877806bb4306f780`: `AskTimedOut` identifies the admitted request and causes cooperative cancel, but the held write still lands and is visible to the next ask.
