# Review startup and launch routing

## Capture startup and reply

Capture reserves a fresh seal ID for one queued request before observing its writer. Hydration takes that exact request ID instead of opening Records; `Review.capturing` uses it to take the queued job. Capture races its reply against the writer ending, not against startup. If the writer ends with the reply already available, the reply is authoritative; a writer ending without one is `WriterStopped`. Neither queue is replayed into another activation.

An optional latch supplied by Binding stops the attempt without interrupting Binding's wait. A caller interruption trips the latch and interrupts the waiter. Only the attempt runs interruptibly: the first seal/ledger commit and capture reply remain protected. Before publication an unsuccessful capture leaves no directory; after journal publication a failed reply does not imply that the pair is gone.

## Launch origin publication

Dispatch saves the launching child before handing its origin to Review. Review publishes the process hint before notifying an already local Review actor. The hint is routing evidence, not a claim or a substitute for a local receipt. A local origin is removed by `TAKE_ORIGIN`, and only its matching request receipt confirms the take. A remote consumer can take the hint once without starting the writer and without removing the remote actor's origin.

## Capture request ownership

The private `capture-requests.ts` table (`SealId → RequestId`) belongs to one Bureau activation, not to a call or a Review actor. Capture inserts before waking the writer; hydration consumes before choosing the Records read; the capture waiter removes the reservation on exit. The queued job and its latch retain their separate owners. The table introduces no service or actor family.
