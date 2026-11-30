# Dispatch and Agents

## Scope

The lane owns `feature/dispatch/{dispatch,events,launch,lifecycle,seat,settlement,wait}.ts` and `feature/agents/{access,agent,agents,registration}.ts`, and their two slice Layout manifests. New internal modules inherit the existing `feature/(dispatch|agents)/` ownership rule. Charts 04 and 17 belong to this lane; Chart 21 (wait and Review observation) belongs to W2-b.

Owned controls: A1, F3b, H2c, P3a, Q3c, Q4, Q6b and W3. A1/F3b/Q6b guard posted completion, late failure, and original-event replay. P3a guards the same-millisecond message ID in a recovery reread. H2c, Q3c, Q4 and W3 guard the shared hook deadline and permission fallback. Q4b, P3b, and the tap-share guard files are used here but owned elsewhere.

The root linter, CI, and the oracle import `AgentIdSchema` from `feature/agents/agent.ts`. Keep that symbol and its source file; it defines the registration order and anchors exact runtime IDs, not a migration alias. The Dispatch entry's event literals and subscriber are also shared with the Station wiring and test support.

## Baseline observations

`sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`) passed the focused witnesses below with the lane tests overlaid.

| Observation | Witness | One-sided baseline mutation and observed failure |
| --- | --- | --- |
| A withdrawal alone does not wake `directorate_wait`. | `directorate_wait observes a withdrawn launch without treating it as a finish` | Add disappearance of a watched call to the wake predicate. The returned body omits `The budget moved to drain` and says the phase is `normal`. |
| Completion text beats conflicting failure metadata for a completed hook. | `a successful subagent hook records completion text ahead of conflicting child failure metadata` | Gate the completion branch on `!reportsFailed(reported)`. The `completion text wins` assertion receives `failed` instead of `completed`. |
| A shutdown interruption leaves custody unchanged; a user stop of the owner halts it. | `an owner session shutdown is not a custody halt, but a user stop is` | Replace `Effect.void` in the `isShutdown` branch with `ended(event, "failed", "execution", true)`. The `shutdown preserves owner custody` assertion sees a newly set `halted: true` instead of the unchanged seal. |
| A failure callback winning the race still owns its receipt when the tap timer fires. | `a tap deadline cannot take failure ownership back from the posted callback` | Replace `Option.isNone(ended) && (yield* Deferred.succeed(answers, "tap"))` with `Option.isNone(ended)` in `tapWrite`. The assertion that the tap is still waiting sees a completed fiber. |
| A seat cannot credit the union of partial region reads by different completed sessions. | `panel seats require one completed reader of every region and allocate in configured order` | In the unread-region count, check a region against every completed session rather than only the candidate. The split-reader assertion receives `completed` instead of `partial`. |
| Invalid bundled lenses abort both transform installations. | `an invalid bundled skill prevents installation of both editor transforms` | Install the agent transform immediately before reading the skill. The no-transform assertion receives an agent registration. |
| The legacy record marker accepts an omitted reread for an ordinary outstanding run, but a supplied stale reread blocks execution, idle and record endings. | `ordinary runs accept an end without a reread, but not a stale reread` | The old switched candidate (`8b0dd00`) fails `the legacy record marker does not require an optional reread`: it yields no revision rather than `completed`. |

Reproduce with a `git archive sem-base` copy, linked frozen workspace `node_modules`, and the two lane test files overlaid, from the package:

```sh
node --test --test-name-pattern='conflicting child failure|withdrawn launch|owner session shutdown' \
  test/dispatch-fixes.test.ts test/dispatch-wait.test.ts
```

The already-admitted D1–D4 tests and mutants are recorded in [pure policy admission](../admissions/policy.md); cross-key reconciliation is separately pinned by [reconcile-key admission](../admissions/reconcile-key.md).

The pure settlement pre-switch proof is `ea2201a`: 10,000 fixed-seed child lists across eight operations, including exact output, order, retained run identity, and recovery with varied history. The switched tree adds the pure `restoring` branch-edge test; swapping only the launch restore target to running fails `restore chose the stored status`.

The compatibility repair (`0a6cbf0`) matched the baseline over 10,000 fixed-seed child lists, including each end marker with and without a reread. After the host event switch (`0e14426`), only tests called the old `finished` adapter. The compatibility witness was the sole record call without a reread. Live events construct execution or idle evidence, and recovery always supplies a reread. The contraction dropped `LegacyRecord`, passed the 10,000-case comparison again on the admitted inputs, and kept regression assertions against stale rereads for all three end markers.

## Lifetime and authority

| Lifetime | Held data | Producer → release |
| --- | --- | --- |
| One pure transition | The input `Dispatch` is also the sole durable-domain field in root context; observations are event data. | Restore routes from status; parent and child transitions may replace `run`; the selector returns it or projects withdrawal. Nothing persists the snapshot. |
| One before-hook invocation | Registration arbitration latch, hook arguments and the sampled start time. | The queued door transition or the bounded hook wait wins. Neither can revoke the activation's post; the later participant can still access this invocation's values, then releases them. |
| One Station share | Failure arbitration latch, original host event, optional tapped Location. | A failure callback before the deadline leaves the Station to handle the error; after it, the callback handles it. An unheard write also owes the original event to its Location and owes the Review key a reconciliation; the replay queue stamps the time it was owed. |
| Review actor | Authority to commit children; direct, live launch origins keyed by call. | Review adds an origin after a successful save and takes it directly without hydrating; Review owns eviction and stop. |
| Process overlap | Consumable launch hint keyed by call; routing hints keyed by session; owed events and reconciliation keys. | The corresponding routing, launch, or Station port owns consumption, pruning and activation overlap. Consuming a process hint does not consume an actor's origin. Dispatch does not own a table here. |

Submission to the Review door and completion after its outcome callback are different observations. No Dispatch hook or tap becomes the write owner by waiting, and a timer does not cancel an accepted post. A quiet successful skip has an answer (`Some(undefined)`); a failed or timed-out wait has none.

`settleChildren` reads host history before the record and rereads inside the door. It always submits against the supplied seal's **embedded `id`**. Do not substitute an actor lookup key or detach the foreign target's update. The admitted mismatch schedule requires that target's own admitted write to finish before the source admits its next ordinary transition.

## Waiting inside the Liaison turn

`directorate_wait` stays in the Liaison turn rather than handing an unfinished review to the caller. Subagent handoffs follow as messages. The first admitted read fixes the watched calls and phase. The observer then emits the current committed seal, including a commit made between that read and subscription. Handover by itself and disappearance of a watched launch are not finishes; only a still-present watched call with no outstanding run of that call is. A report or phase move can also wake the tool. The tool does not become a writer or stop subagents.

The watch policy pre-switch proof is `457a3d2` (10,000 fixed-seed child lists). Independent tests exercise withdrawal, initial observation catching an earlier commit, and handover. The pure summary projects current and historical verdicts at or after the particular run's start, so a follow-up reports its own round, not earlier rounds of the same child session.

## Comment ledger admission

The lane manifest closes 177 W1-f rows. The repository-wide count of 184 also includes three platform-entry, two workflow-entry, one Ship pilot, and one W1-e resolution. Protocol destinations are reserved for agreements across the host hook, Station, Review door, or other components. A named field or branch that already expressed the old comment on `sem-base` is evidence for discarding that redundant comment, not a new transfer.

The following focused additions ran against untouched `sem-base` before being used as ledger evidence. Each negative changes one baseline decision and fails at the indicated assertion:

| Witness | Baseline mutation | Failed assertion |
| --- | --- | --- |
| Reported late child | Replace `sessions.interrupt(sessionID)` with `Effect.void`. | `the exact late child is stopped` |
| Reported late child | Drop `claimed(reported, sessionID, agent, title)` from reported-origin matching. | `a different launch is not stopped` |
| Available panel seat | Replace `going` with `false`, ignoring the latest outstanding run. | `the latest live run reserves its seat` |
| Available panel seat | Sort the missing model references before selecting the first. | `configuration order wins over sorting` |
| Available panel seat | Remove the empty-region guard from `missingSeats`. | `a review without regions has nothing to allocate` |
| Duplicate child claim | Remove the check for a session linked by an earlier fold result. | `the second exact match remains unlinked` |
| Duplicate child claim | Remove the precheck for an already-held session. | `a later owner prevents even the first exact match` |

W1-f's measured G1–G8 counts fell from `216,4,4,0,0,0,0,5` to all zero. L1–L4 fell from `3,9,2,0` to all zero. The lane budget records those measured values without changing another owner's allowance.

The historical production-graph proof is pinned by commit `38e4b05b58a41d380af53e881078177657ecffa4` and compares against lane source `063faf3`. A separate replay compared all six groups on `2637383`; neither run is exact evidence for the subsequent validation-order repair. The independent worker owns re-pinning the external proof. The three temporary assignment, permission and event comparison files were removed; no ledger row or control uses them. The targeted regressions remain.

The isolated lane supplies `SessionHints` and `WriterCarryover` from the legacy Claims layer to verify the real Dispatch consumers without changing process slots. At integration retain the W1-b producers and root wiring, not the isolated compatibility layer. Keep Dispatch's `afterHandled` consumers and the shared malformed-event claim-release witness from `6dd4b07`.

### Validation order

The installed host data codecs reject wrong-type creation titles, non-session parent IDs, and non-message inbox IDs. These are not valid persisted packets. The Station subscription and owed-event handoff nevertheless carry the host adapter's payload through to Dispatch without a second decode. The tap regression injects those rejected shapes at that handoff, not at a fake persisted decoder. `sem-base` ignored out-of-slice creation before looking at the parent and ignored inbox delivery, cancellation, and marked enqueue after the routing miss. The `2637383` projection emitted warnings by validating those fields first. The repair classifies the event and carries the callback's fields to the same consumers; explicit date conversion remains before routing, and transition and stored-record checks remain in place.

The owed replay test uses a raw `session.moved` packet with no `data`, not a stored host input. This replay reaches Dispatch without going through Ship. Dispatch ignores the move without accessing its data, skips epoch conversion for shutdown, and still converts a delivery epoch before a routing miss.

`Dispatch` still rejects `endedAt: null` on decode. The already-held claim test uses an explicitly unchecked in-memory session to distinguish deciding before stepping from a speculative transition; it does not assert that the invalid session can be persisted. A real new link still validates. The separate pure reread test treats `last` as an opaque comparison key: the same string stands, a different one does not. The host message codec and stored inbox ID schema are unchanged.
