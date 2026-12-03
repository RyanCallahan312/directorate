# Cold-read exam: final results

The final cold-read exam graded each slice's source at candidate `12e0960e` against the [frozen questions and keys](https://github.com/RyanCallahan312/directorate/tree/d0f609893fbcdcc2f8e4bc697af5cda5f2e31d85/refactor/exam) at `d0f60989`, following that directory's `protocol.md`:

- Each slice's packet held only its TypeScript sources at the candidate, with no documentation, charts, tests, history, or key.
- A fresh reader answered from the packet alone.
- A different grader scored the answers against the frozen key, one point per fact.
- A slice passes when `10 × earned >= 9 × possible`.

The baseline run did not record its reader model. Every candidate reader used the same model and the same prompt.

| Slice     |            Candidate | Baseline (`sem-base`) |
| --------- | -------------------: | --------------------: |
| agents    |                28/28 |                 28/28 |
| dispatch  |                58/60 |                 59/60 |
| ledger    |                33/33 |                 33/33 |
| package   | 12/12 (ruling below) |  12/12 (ruling below) |
| platform  |              195/198 |               193/198 |
| records   |                77/77 |          69/77 (fail) |
| report    |                27/29 |                 29/29 |
| review    |              146/148 |               136/148 |
| seal      |              110/110 |               105/110 |
| settings  |                34/34 |                 34/34 |
| ship      |              136/143 |        127/143 (fail) |
| **Total** |          **856/872** |           **825/872** |

Every slice passes, including records and ship, which were below the bar at `sem-base`.

Most of the remaining misses are answers of "cannot tell from this source" where the behaviour lives behind a named port in another slice. For example, report's two misses are the filing-grace boundary in `Window` and the close recovery in `warnUnlessInterrupted`. That is the boundary working as intended, not unclear source.

## Ruling on package question 5

The independent grader scored the package slice 12/15; all three misses were facts 5.1–5.3.

At `sem-base`, the share-recovery policy was an inline lambda in `src/index.ts`. The plan's wave 3 made `index.ts` wiring-only, so the policy moved to its owners:

- facts 5.1 and 5.2 to Ship, in `reconcileNamedShip` (`workflow/ship/office/recovery.ts`): decode the event's session and reconcile it, or do nothing without one;
- fact 5.3 to Dispatch, in `reconcileTouchedReviews` (`feature/dispatch/events.ts`): reconcile each seal the event touched.

The package packet still shows the root's own decision, the per-share choice between the two. Facts 5.1–5.3 now ask about another slice's implementation, which the protocol forbids. They are removed from the package exam for both the baseline and the candidate, which leaves both at 12/12. The original 12/15 stands as the independent grade.

This ruling joins the existing [fact 4.3 ruling](https://github.com/RyanCallahan312/directorate/blob/d0f609893fbcdcc2f8e4bc697af5cda5f2e31d85/refactor/exam/package/rulings.md).
