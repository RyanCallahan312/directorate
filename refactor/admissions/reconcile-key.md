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

Copied the permanent leaf unchanged into a private `git archive sem-base` checkout (`e6e803f37e77c69426cb72983c4c773f323b34c8`) and installed the baseline lockfile with `bun install --frozen-lockfile`. Ran:

```sh
node --test packages/opencode-directorate/test/review-reconcile-key.test.ts
```

Untouched baseline: **2 passed**. In that private copy, replaced exactly one occurrence in `workflow/review/logic.ts` (asserted match count was one):

```diff
-            settleChildren(seal).pipe(
+            settleChildren(Seal.make({ ...seal, id: input.id })).pipe(
```

That mutation normalizes the write key to the actor's key before dispatch reconciliation. Re-running the permanent leaf exited **1**: the same-key neighbor passed; the mismatch failed `A admits the competing command only after the authoritative record commits`. At A's command entry, the mutant had completed A's dispatch and left B's running. This is a stored-payload assertion, not a timeout or an assertion about routing. The original diagnostic mutation result (`inline reread` instead of `B ask`) is recorded at `785ad7a`.
