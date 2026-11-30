# W2-a: questions

Frozen exam: give the reader only `src/workflow/review/` from the refactored tree. Score one point per numbered answer; require nine of ten. Grade semantics, not identifier or state spelling. No question requires reading another slice’s implementation.

1. How does a fresh or recheck request reach its Review actor? Who prepares the attempt, who writes the pair, who answers, and what does the next writer do after a stop?
2. What can cause startup to choose capture, open, or closing? What does each terminal outcome mean?
3. What are the five purposes being served in parallel while a review is open? What stops or survives when it leaves open, and how can it reopen?
4. Where do `TRANSACT`, `REPORT`, `AUTO_REPORT`, `REFRESH`, `STORE_CHANGED`, and `GET_SETTINGS_LINE` go, and what answers each? Which filing has no caller?
5. What do `LAUNCH`, `TAKE_ORIGIN`, `RECONCILE`, `cancel`, and `YIELD` do while the actor is busy? How does the local caller know it won a take?
6. Who determines drain, lockdown, and filing eligibility? What happens when the wall clock crosses a boundary before its timer, or when filing fails?
7. How do observation and lockless reads find the committed seal? When can observing bring a writer up, and why can the same seal be observed again?
8. What wakes a stalled Liaison, who writes intent/outcome, and what happens after reload if host admission was uncertain? How does a user interruption change the result?
9. Who decides and commits a takeover, retirement, and ship stamp? Which calls wait, which notify, and why doesn’t the closing epilogue wait for the Binding?
10. Which Review capabilities own capture, door work, settings, launch tracking, observation, and reconciliation? Which facts are persisted, live actor data, or scoped jobs/replies? What data differs between a refresh and a recheck?
