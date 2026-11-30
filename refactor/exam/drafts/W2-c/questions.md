# W2-c: questions

Source-only exam. Provide the refactored Review slice source, including Binding and local capability/primitive declarations; no docs, charts, tests or history. Grade the semantic points, not exact names.

1. **Q01** Who owns START admission and the caller’s answer? Which states can admit it, and what distinguishes the last accepted request from the request being served?
2. **Q02** Trace fresh, recheck, resume and replacement. Who decides whether they proceed, who commits the review, and when may the prior review be filed?
3. **Q03** What does the intent store own? Explain when an intent is first written and what happens after retirement fails, marker fails, or link fails.
4. **Q04** Give the hydration decision for no intent, an uncommitted replacement, a takeover now owned elsewhere, a changed owner of an unreported prior, and a surviving committed proposal. Who gets an answer?
5. **Q05** What makes an intent eligible for boot repair in this activation? How does this differ for legacy intents and for a Binding brought up by demand?
6. **Q06** Which work can cancel stop, and which work can it not undo? Explain the lifetime of the Binding latch, the reply waiter, and the Review capture’s reference to the latch.
7. **Q07** How does an open/take failure become a successful continuation? What evidence differentiates new-capture and resume cases?
8. **Q08** Who can put or remove a session marker? How are clears queued and what does YIELD do during a clear? Why can neither an old clear nor an old hint drop erase a newer binding?
9. **Q09** Trace the wait graph through prior-review filing and its epilogue. Why is yielding `clearMarker` not a wait on Binding, and what single ownership-preserving change would turn it into one?
10. **Q10** Which live and recovered changes notify Ship? Who decides whether to associate it and who may actually write `seal.ship`, including on a reported seal?
11. **Q11** What makes a review interrupted at the exact creation and resume timestamps? How does explicit resume affect durable halt, and how do the callers use the result?
