# §4.0 · W2-b-KEY: reconciliation across stored keys

[`review-reconcile-key.test.ts`](../../packages/opencode-directorate/test/review-reconcile-key.test.ts) characterizes the real Review bureau, Mailroom, storage, and `directorate_diff` tool for the mismatch in [observable.md](../observable.md) and its ordinary same-key neighbor.

Both records start with a running dispatch for the same child session; the host shows that child's successful idle turn. The records have distinct descriptions, generations, and dispatch calls and prompts. Only the mismatch fixture writes schema-valid bytes directly under A with an embedded ID of B. Both `Records.load(A)` and `Records.open(A)` return the A payload with that embedded ID; this does not show that any ordinary writer creates such a record.

| Gate | A stores B's ID | A stores its own ID |
| --- | --- | --- |
| B is inside an admitted `Sessions.mutate(B, BackgroundWrite, …)`; A is reconciling | The tool's host permission check names A. A's tool ask opens. Releasing the second child-history read opens a separate B ask, not the in-door reread. B has not admitted that ask; A has neither admitted nor answered the tool. | The same permission check and tool ask target A. Releasing the second read reaches the in-door reread without a B ask. A has not yet admitted or answered the tool. |
| While B is still held | `ReviewBureau.adopt(A)` returns `undefined` even though A is reconciling; `Records.load(A)` returns A's unchanged payload. Both files are byte-identical to the fixture, and the B holder's caller has not returned. | Same at the in-door gate. Once that read is released, A can complete its own dispatch and answer the tool **before** B is released. |
| Release B | The B holder returns B's description without writing. The nested transaction can now reach its own in-door history reread. Holding that reread keeps both files unchanged and A's tool still unadmitted and unanswered. | B's holder is released only after A's tool returns. It returns B's description and B's file remains byte-identical. |
| Finish reconciliation and the competing tool | B's nested door ask returns the `true` Mailroom acknowledgement before A's tool ask returns its own `true` acknowledgement. The tool returns content starting `No matching regions.` B's own child becomes `completed` at the host idle time; the rest of B's encoded seal is unchanged, and A stays byte-identical with its child still `running`. | The only door ask observed after B was held is the tool's, which returns `true`. The tool returns the same `No matching regions.` result; only A's own child becomes `completed` at the host idle time. |

`ReviewBureau.adopt` waits for the actor to run, not to finish reconciliation. The reconciliation's inner door holds the actor input key, but dispatch recovery calls `Sessions.mutate` with the ID embedded in the loaded seal. When those keys match, the door stages and commits inline. When they differ, the door awaits the other key's real command. The `true` above is a Mailroom receipt, not the background transition's `out: undefined` or the public tool payload. See `workflow/review/logic.ts:209–223,355–371`, `feature/dispatch/events.ts:235–293`, `workflow/review/bureau.ts:796–840,1073–1110,1362–1365`, and `records/repository.ts:292–304,406–420` under `packages/opencode-directorate/src/`.

The harness gates the host's second history read (before the write) and third read (inside the transition), and observes real Mailroom channel opens, admission receipts, and ask returns. A channel opening is not an actor admission. The clock is fixed; the five-second test timeout only bounds failure and does not drive any ordering. B's holder waits only on the test's release, not on A. This is evidence of a conditional cross-key wait and its effect on a competing command, not a deadlock reproduction.

## Admission replay

Copied the checked leaf unchanged into a private `git archive sem-base` checkout (`e6e803f37e77c69426cb72983c4c773f323b34c8`) and installed the baseline lockfile with `bun install --frozen-lockfile`. Ran:

```sh
node --test packages/opencode-directorate/test/review-reconcile-key.test.ts
```

Untouched baseline: **2 passed**. In that private copy, replaced exactly one occurrence in `workflow/review/logic.ts` (asserted match count was one):

```diff
-            settleChildren(seal).pipe(
+            settleChildren(Seal.make({ ...seal, id: input.id })).pipe(
```

That mutation normalizes the write key to the actor's key before dispatch reconciliation. Re-running the leaf exited **1**: the same-key neighbor passed; the mismatch failed `reconciliation uses the embedded key for its write` (`actual: 'inline reread'`, `expected: 'B ask'`). Both observations can win the same gate race, so a changed route fails at the assertion, not a timeout.
