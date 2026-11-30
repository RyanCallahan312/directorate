# W1-a Pump custody and routing

Scope: rows 86, 113, 114, 123 and 132 only. Original blocks are in `refactor/ledger/baseline.json` and `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`). Candidate product source is `7a80735f6abe6a56ba34db1de3ae89ccc811f268`; the companion patch changes tests only.

## Per-ID proposed resolutions

Paths below are relative to `packages/opencode-directorate/`. Test titles in the table are static `node:test` registration names and proposed `property` destinations in `test/mailroom.test.ts`. They are not applied to the ledger by this receipt.

| ID | Original witness and rule | Current witness and scope |
| --- | --- | --- |
| 86 `A1-cf72263a605e702f` | `src/platform/mailroom.ts:243,1507–1533`: `ClaimContested` means the foreign holder kept the claim through handover. | **a foreign holder survives exactly three claim attempts, or an immediate close or last cancellation**. Exhaustion returns the `ClaimContested` instance with exact token and key, not `AskTimedOut`; the real native table still reports the same holder and the caller did not hydrate. Production names are `takeClaim`, `awaitHandover` and `claiming`. |
| 113 `A1-68a349dda768df5e` | `src/platform/mailroom.ts:599–629,726–815`: requests and lifecycle markers queue in arrival order, queued cancellation removes its own entry, and END stops the Pump. The adjacent claiming override for CLOSE is captured in row 114, not a FIFO exception to hide. | **the handover marker preserves preceding FIFO work and moves only the surviving tail to a fresh writer**, with **an idle writer END releases custody without a subsequent command or close** as the independent END witness. The first test holds a real command while enqueuing another ask, a withdrawn ask, STEP_DOWN, a succeeding ask and a non-flushing CLOSE. The earlier ask commits on the incumbent, the first lifecycle marker wins, and the withdrawn ask never commits. The second stops a real idle aggregate, reads released custody before issuing another command, then reads the successor's stored total. `test/machine-routing/pump.ts` also checks queued cancellation while claiming; the existing hydrating-handover and `mailroom-schedules.property.test.ts` cases cover the hydration arrival boundary and requests preceding a drain CLOSE. This is not a claim that observers are FIFO (they can pass the backlog) or that END interrupts an admitted commit. |
| 114 `A1-1ab61bf9073df25e` | `src/platform/mailroom.ts:632–690,1746–1749`: at most three attempts with a 30 s cap on each intervening wait; close and the last cancellation stop claiming immediately. | **a foreign holder survives exactly three claim attempts, or an immediate close or last cancellation**. The same scenario exercises exhaustion, close at the first wait and two caller withdrawals at the first wait. It counts actual claim and handover API calls, checks 29,999/30,000 ms boundaries on both waits, checks that a remaining caller keeps the Pump busy, and observes immediate stop on last withdrawal via the epoch's native probe. The exact holder readback is independent of the clock and unchanged on every exit. |
| 123 `A1-b1fed7c75cd4469f` | `src/platform/mailroom.ts:1091–1118,1540–1555`: notify the writer, give it up to 10 s to flush, transfer unserved work. | **the handover marker preserves preceding FIFO work and moves only the surviving tail to a fresh writer**. Observes actual flush entry and completion, no tail commit/hydration before flush, then exact successor reply and disk total. Reuses **V3** and its exact baseline/candidate control history for 10 s versus 30 s and early flush completion; the new test is about transfer and ordering, not a duplicate duration case. |
| 132 `A1-f4052181dcf0a2cb` | `src/platform/mailroom.ts:1062–1080,1730–1749`: join the writer's scope before releasing, then a successor can hydrate and queued work can move. | **the handover marker preserves preceding FIFO work and moves only the surviving tail to a fresh writer**. Holds the incumbent finalizer and reads its actual holder token, no bulletin and one hydration. After release, a native subscriber reads an unheld claim with zero live writers; the queued request reads the persisted total through a fresh holder token. The strengthened **demand handover: another activation asks the holder to step down, then rehydrates the key from the store** repeats the finalizer custody check with a different activation as successor. Also see I3 and `test/xstate-effect-release-equivalence.test.ts` for release/announcement ordering and defect semantics; no claim is made that a defecting resource finalizer releases custody. |

W2's Station owed-replay control guards retaining an event whose write was interrupted before posting. It does not prove Pump-level FIFO or transfer. The W2-e commit/stop evidence corroborates waiting for an admitted commit and preserving its durable result; it is not a substitute for the queued-request, bulletin and successor readbacks above.

## Verification

- Candidate: focused formatting, Oxlint, and 57 tests passed (`mailroom`, machine routing, Mailroom schedules, release equivalence, and Station owed-events).
- Clean `sem-base`: all four witness titles passed in an archived checkout using the baseline product source. The replay adapts only the test fixture API (monolithic Claims, `office.peek`, and service wiring).
- Isolated negatives are applied one at a time to `sem-base` `src/platform/mailroom.ts`. The scratch replay and logs are under `$TMPDIR/opencode/w1a-pump-handover.t9sFX2`. All substantial commands use the canonical exclusive lock.

| One-sided change | First observed failure |
| --- | --- |
| Report the claimant's own token as the `ClaimContested` holder | Expected `foreign#1`, got the contender's token. |
| Allow two attempts instead of three | At the second pre-cap readback, `[attempts, waits]` was `[2, 1]`, not `[2, 2]`. |
| Cap each handover wait at 29,999 ms | The first pre-cap readback found `[2, 2]`, not `[1, 1]`. |
| Ignore CLOSE while claiming | Close was still pending after the claiming turn, without advancing the clock. |
| Remove stop on last claiming cancellation | The native epoch probe stayed busy after both callers were gone. |
| Prepend STEP_DOWN ahead of requests | The earlier ask had not settled when flush began. |
| Prepend CLOSE ahead of requests and STEP_DOWN | The actual flush gate was not entered. |
| Suppress the interrupted caller's CANCEL send | The actual flush gate was not entered: the abandoned ask blocked the handover. The earlier `answering`-only mutation did not hit this schedule. |
| Ignore END notification | The incumbent token remained held after the aggregate ended. |
| Fail the yielding tail instead of requeueing it | The tail failed instead of replying with the committed total `7`. |
| Release before writer scope closure | The claim was unheld while the resource finalizer was blocked. |
| Omit the stop bulletin after release | The listener saw no notification. |

All twelve isolated runs exited 1 on assertions, without a test timeout. The first CANCEL replay's script expected a later disk assertion; the log instead shows the earlier flush gate failure recorded above.
