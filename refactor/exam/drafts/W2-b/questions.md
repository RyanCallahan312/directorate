# W2-b: questions

Use only the comment-free Review slice, including its Binding, request, and machine sources. Grade each question against its corresponding key entry; do not require knowledge of Mailroom internals, external tests, or chart labels.

1. Where do `directorate_seal`, `directorate_refresh`, and `/directorate-review` hand off? Which one only submits a host prompt? What input does each reject before handing off?
2. Who owns one activation’s Review Office? What must be available by hydration, and why can the public `Sessions` and `ActiveSeal` ports not each create an Office?
3. For new capture, ordinary mutate, typed refresh, and a post, who takes the body, who can cancel, and who answers? When can failure coexist with a committed new seal?
4. Which mutate path commits inline, and what exact identity makes it legal? What distinguishes a direct transition receipt, a queued command answer, and a detached notify? Give an example of each from the slice.
5. How does the observing machine choose local, remote, and unheld? When is the one-second delay used? What ends the stream, which state needs a holder token, and what can make it emit the same seal again?
6. How does a prefix request avoid waiting behind a wake or another busy command? Distinguish successfully serving no settings text, unreadable settings, and not serving the line at all; what does the hook do when review lookup times out?
7. A boot or gap finds a review. Which reviews qualify, which paths wait, and when is immediate run settlement skipped? What does the actor do with a reconcile request received while busy?
8. What authorizes a recovery wake? What does the wake write before sending, and when can an earlier intent or interruption prevent the send?
9. Who resumes a stopped filing epilogue, and how can it safely tell the owner’s Binding to clear its marker? Who separately decides whether an interrupted replacement actually committed?
10. Which launch records are local versus process hints? What proves a local take won, and does taking a remote hint remove the other activation’s actor record?
