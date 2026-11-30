# §4.0 · W2-b-KEY: reconciliation across stored keys

This admission covers the mismatch in [observable.md](../observable.md) and its ordinary same-key neighbor. The permanent leaf checks storage and caller behavior. The original `directorate_diff` and Mailroom trace below is diagnostic evidence for `sem-base`, not a required implementation.

Both records start with a running dispatch for the same child session; the host shows that child's successful idle turn. The records have distinct descriptions, generations, and dispatch calls and prompts. Only the mismatch fixture writes schema-valid bytes directly under A with an embedded ID of B. Both `Records.load(A)` and `Records.open(A)` return the A payload with that embedded ID; this does not show that any ordinary writer creates such a record.

## Permanent observable contract

[`review-reconcile-key.test.ts`](../../packages/opencode-directorate/test/review-reconcile-key.test.ts) holds B in a real `Sessions.mutate` transition. A starts reconciliation and pauses with the child's first history response held at the host boundary. The test starts a second `Sessions.mutate`, this time for A, while that response and B are held. `adopt(A)` returns `undefined`, `Records.load(A)` still returns A's original payload, and neither stored record nor the competing command's admission or return has advanced.

The competing command is real but non-writing: its transition samples both files synchronously on entry and returns A's description. At that entry the authoritative record must already have committed its own `completed` dispatch at the host idle time, and the other record must be byte-identical. This check happens at admission, not only after the caller returns. In the mismatch case the test releases B and requires B's holder to return its own description, then A's competing caller to finish. In the same-key case A's command must finish before the test releases B.

No actor states, Mailroom routes, channels, acknowledgements, or count/order of later host reads are checked. A different mechanism can perform the B commit and make A eligible to serve its command once the commit is visible; the test does not require A to issue or await a B Office ask. The fixed clock and Deferred gates set the schedule; the wall timeout only bounds failures.

## Baseline-only diagnostic trace

This table is from the original probe and its checked version in `785ad7aea062846ba8448ec8ec98aa70dcdb317a`. It records what `sem-base` did internally, not what an acyclic G5 implementation must do.

| Gate | A stores B's ID | A stores its own ID |
| --- | --- | --- |
| B is inside an admitted `Sessions.mutate(B, BackgroundWrite, …)`; A is reconciling | The tool's host permission check names A. A's tool ask opens. Releasing the second child-history read opens a separate B ask, not the in-door reread. B has not admitted that ask; A has neither admitted nor answered the tool. | The same permission check and tool ask target A. Releasing the second read reaches the in-door reread without a B ask. A has not yet admitted or answered the tool. |
| While B is still held | `ReviewBureau.adopt(A)` returns `undefined` even though A is reconciling; `Records.load(A)` returns A's unchanged payload. Both files are byte-identical to the fixture, and the B holder's caller has not returned. | Same at the in-door gate. Once that read is released, A can complete its own dispatch and answer the tool **before** B is released. |
| Release B | The B holder returns B's description without writing. The nested transaction can now reach its own in-door history reread. Holding that reread keeps both files unchanged and A's tool still unadmitted and unanswered. | B's holder is released only after A's tool returns. It returns B's description and B's file remains byte-identical. |
| Finish reconciliation and the competing tool | B's nested door ask returns the `true` Mailroom acknowledgement before A's tool ask returns its own `true` acknowledgement. The tool returns content starting `No matching regions.` B's own child becomes `completed` at the host idle time; the rest of B's encoded seal is unchanged, and A stays byte-identical with its child still `running`. | The only door ask observed after B was held is the tool's, which returns `true`. The tool returns the same `No matching regions.` result; only A's own child becomes `completed` at the host idle time. |

`ReviewBureau.adopt` waits for the actor to run, not to finish reconciliation. The reconciliation's inner door holds the actor input key, but dispatch recovery calls `Sessions.mutate` with the ID embedded in the loaded seal. When those keys match, the door stages and commits inline. When they differ, the door awaits the other key's real command. The `true` above is a Mailroom receipt, not the background transition's `out: undefined` or the public tool payload. See `workflow/review/logic.ts:209–223,355–371`, `feature/dispatch/events.ts:235–293`, `workflow/review/bureau.ts:796–840,1073–1110,1362–1365`, and `records/repository.ts:292–304,406–420` under `packages/opencode-directorate/src/`.

The original diagnostic gated the second history read (before the write) and third read (inside the transition). A channel opening was not an actor admission. B's holder waited only on the test's release, not on A. This is evidence of a conditional cross-key wait, not a deadlock reproduction.

## Admission replay

Copied the permanent leaf unchanged into a private `git archive sem-base` checkout (`e6e803f37e77c69426cb72983c4c773f323b34c8`) and installed the baseline lockfile with `bun install --frozen-lockfile`. For an exact replay, use the immutable leaf from `2d6ea67ccad7a64da6d270173cb9827a1156f432`, before the switch to `ReviewDoor`:

```sh
git show 2d6ea67ccad7a64da6d270173cb9827a1156f432:packages/opencode-directorate/test/review-reconcile-key.test.ts \
  > "$baseline/packages/opencode-directorate/test/review-reconcile-key.test.ts"
```

Ran from the baseline checkout:

```sh
node --test packages/opencode-directorate/test/review-reconcile-key.test.ts
```

Untouched baseline: **2 passed**. In that private copy, replaced exactly one occurrence in `workflow/review/logic.ts` (asserted match count was one):

```diff
-            settleChildren(seal).pipe(
+            settleChildren(Seal.make({ ...seal, id: input.id })).pipe(
```

That mutation normalizes the write key to the actor's key before dispatch reconciliation. Re-running the permanent leaf exited **1**: the same-key neighbor passed; the mismatch failed `A admits the competing command only after the authoritative record commits`. At A's command entry, the mutant had completed A's dispatch and left B's running. This is a stored-payload assertion, not a timeout or an assertion about routing. The original diagnostic mutation result (`inline reread` instead of `B ask`) is recorded at `785ad7a`.

## Failure, handover, and reciprocal keys

`sem/evidence-review-ordering` at `be4cbaf052a1a0f7c22e7f0bcb626145eade11af` retains five test-only probes and their replay commands in `refactor/review-ordering-probes.md`. Its entire package `src` tree is identical to `sem-base`. Nine tests passed in an independent replay. These schedules distinguish user-visible outcomes from the diagnostic record of which internal offer or callback ran.

| Schedule | Baseline outcome | What distinguishes it |
| --- | --- | --- |
| B fails its settlement rename | A has not entered at the held rename. After failure, A enters and returns its own description; neither seal file changed. Recovery warns naming A and carrying B's rename failure. | Changing only that warning to `Debug` fails the warning assertion. The experiment does not order warning delivery against A's entry. |
| An armed successor takes A before the old writer receives history | A's claim transfers and the old read is interrupted with its gate still closed. The old activation stays open and B remains held. The successor reads its own history; when A's contender enters, B's child is complete and A's bytes are unchanged. | Without arming the successor the ordinary transition enters first. This changes a precondition, not production code. The probe does not cover a handover after submission of B's write. |
| Two running reviews embed each other's IDs | With both first histories released, both recovery commands are offered but neither is accepted. Both files and both holders are unchanged. Interrupting the two ordinary callers returns interruption-only exits without either transition entering. | Changing only B's embedded ID to B lets both ordinary callers return, with only B's child completed. The teardown release is not part of the observation. |
| Let the reciprocal calls reach the real door timeout | All four original asks share a start instant. At +119,999 ms the ordinary callers are pending. At +120,000 ms both fail with `AskTimedOut` naming their own keys; neither entered, both files and holders are unchanged, and each recovery warned naming the opposite key. Fresh recovery work was observed at expiry. | Changing only `TOOL_DEADLINE` from 120s to 121s leaves both callers pending with no recovery warning at +120,001 ms. This is a deadline assertion under `TestClock`, not a harness timeout. Order among simultaneous expirations is not established. |

A candidate cannot treat failed writes as successful commits, let the contender start early, or give it a fresh time budget when it leaves a queue. For reciprocal keys, the measured result is a bounded timeout for the original callers, not a permanent deadlock.

## Handover after B admits the write

An armed successor requested A while the old activation stayed open. A's claim transferred and the old recovery ask was interrupted in both cases. Changing **only where B was held** changed which writer committed:

| Point at which the successor requested A | B's write |
| --- | --- |
| B was rereading history inside its admitted transition | Interruption stopped the reread before commit. The successor made the only seal rename. |
| B's completed payload was in its temporary file, with the real rename held | The old B writer finished the rename after A handed over and before the successor received history. The successor made no second rename. |

In both cases the successor's ordinary A transition saw A's original bytes, B's completed bytes, and the successor's A claim **at entry**. This is a matched pair of schedules, not a production mutant. Admission alone does not identify which side of the cancellation boundary B has reached.

Closing the old activation's actual Layer scope at the held rename gave a separate observation: A's claim was released while B still held its claim and close was pending. The successor took A and began its own history read. At close return B's write had landed and its old claim was gone; the successor's ordinary A transition had still not entered. No clock advancement or forced drain was needed.

`sem/evidence-recovery-unload` at `0619c3d11c961858cdc6f03b0ce17d420afe96f6` retains both probes, replay instructions and raw logs (`refactor/review-ordering-probes.md`, `refactor/review-unload-probe.md`). Its package `src` tree equals `sem-base`; an independent replay passed all three new cases and verified the six published SHA-256s. These cuts do not establish the ordering of a previously queued old A command or the behavior of an unarmed successor.

## A posted write returns ownership before its transition runs

With A's first evidence read held, a real post to A returned its receipt with both files unchanged and before either the transition or its callback entered. On mismatch the transition waited for B's writer and saw B's completed bytes on entry. On equal keys the posted transition and its callback finished while unrelated B stayed held. In both cases the settlement returned A's description only after the callback returned. An ordering mechanism that blocks the ownership receipt as well as admission breaks this distinction.

The two schedules and a caller-side mutant that waits for settlement before exposing the receipt are preserved at `2c425bd1af8331ae672a04a8c5b721d1dd0becf0` on the same evidence ref (`refactor/review-post-probe.md`). Independent replay reproduced both schedules and the mutant's early-receipt assertion failure, without a timeout. This probe does not specify ordering among multiple posts.

## An older ordinary offer keeps its place across a handover

With B held, the old Pump offered an ordinary command to A and got a busy, non-admitting receipt. Only then did an armed successor request A's claim. At 29,999 ms both callers were pending, both holders and files unchanged. At 30,000 ms the successor began another claim wait; the old claim still held. The probe releases B before either ordinary request's 120-second deadline.

After B was released, the old A transition entered **under the old claim**, with A's original bytes and B's dispatch committed. The successor's transition subsequently entered under its own A claim and saw the same bytes. Moving the old offer behind the handover instead let the successor acquire A while B remained held. A candidate cannot move an already-offered ordinary command outside its queue and let step-down overtake it, or replay it under a different holder. This does not order the old caller's return against claim transfer, or establish what a prequeued activation close does.

`sem/evidence-recovery-unload` at `a8c740bc48c54fa623ca48e19aba1235bcb33097` retains the fixture and traces in `refactor/review-queued-handover-probe.md`. Production matches `sem-base`. Independent replay verified all four hashes, the original schedule and the changed-offer fixture's custody assertion failure. The changed fixture is not a production mutation.

## Returning from close does not imply that the claims were released

With A's ordinary request already offered but not admitted, closing the activation's actual Layer scope fenced it and started the drain. Both old holders and both original files were still present just before the 30-second close cap. What happened next depended on when B became available:

| Release B | What the caller and the store observed |
| --- | --- |
| Just before the cap | A entered once under its old claim, with A unchanged and B's run committed. Close returned with neither claim held. |
| Just after the cap | Close returned first, with both original holders and files and no A entry. Releasing B then allowed the same old A request to enter under its old claim and succeed. |
| After A's original 120-second request deadline | A timed out under its original request ID without entering. Its claim released while B remained held and unchanged; the foreign B request was interrupted without an offer. B's own work later completed its run. |

Changing the schedule so that close preceded the ordinary offer released A while B was still held; the late request received `MailroomClosed`. No successor was involved. These cuts do not specify a total order among unrelated timers. The test, diagnostic traces and replay commands are at `f8f29788876d6d76c730d4936b13edb604d18944:refactor/review-queued-close-probe.md` on the evidence branch. Independent replay reproduced all three outcomes and the changed-order custody assertion failure.
