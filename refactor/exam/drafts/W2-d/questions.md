# W2-d: questions

Cold-read exam: use only comment-free Ship source. No plan, charts, tests, or platform implementation required. Score each numbered fact in the key independently; equivalent names count.

1. Which messages enqueue work, which bypass the job queue, and how does the Office distinguish receipt from answer?
2. In what order is ready work selected? What does deletion do to a held read versus a held commit, and what can caller cancellation still prevent?
3. Who decides, writes, and replies for status, command inquiry, ordinary commit, and submission? What happens when intent, send, or acknowledgment fails?
4. What do the three live regions and `restore` do? Distinguish waiting, executing, parked, woken, paused pending/clear, complete, gone, and yielded.
5. When may render replace a marker? What happens to its other findings, and what prevents an older result or stale render from overwriting durable work?
6. When does a successor reconcile, when must it wait, and what authorizes advancement or repair? Who writes the review stamp versus the ship chain?
7. What does the next writer inherit from a stopped writer, and what does it reconstruct? Why can a claim outlast a close that already returned?
8. What chooses review/resume/recheck/fix/finish/conclusion? What makes that decision stop without taking another step?
