# Review bureau to machine contract

## Invoke results and adoption

The bureau answers a caller inside the job, after any commit. The machine adopts the invoke result separately. `OutcomeSchema` describes how the job ended; it is not an admission, reply, or write receipt. A `Transacted` result gives the completion clock sample and the optional authoritative seal and store version. Absence of a new seal leaves the current seal in the machine. A version returned without a new seal may be an authoritative stamp reread; it does not assert that a write took place. `CommittedSchema` carries the seal a commit left and an optional version.

## Command inputs and reply ownership

A `DoorJob` leaves the caller’s transition in the activation-owned queue until capture or transact takes it. The taken job runs the transition, commits if needed, and answers the caller before the machine adopts the result. The actor context does not hold the body or its reply.

`Report` carries the Liaison’s guarded tool call, prose, and request ID into `filing`. `AutoReport` instead describes either retirement for a replacement (the requesting Binding can supply an abandoning session and await a reply) or unattended deadline filing (no request ID and no caller to answer). `FilingRequestSchema` distinguishes the two at the receiving state. A refresh carries its guarded tool call and request ID into `refreshing`, which answers on its own channel.

## Desk and settings replies

`ReviewDesk` connects the machine’s actions and invoke producers to the same activation-local command bodies and cancellation latches. `take` transfers a queued body; `cancel` trips only the exact registered request latch. The desk connects filing and refresh to their reply-owning workers and supplies the activation’s current loaded time to probe and wake.

`line` attempts one reply per listed request ID. A served result wraps the optional text in `Some`, so `Some(undefined)` (served, no line) is distinct from `None` (not served). The action itself has void completion, not another receipt.

## Missing seal input

Capture uses a request ID to locate its job, not a seal from machine state. Seal-taking invocations accept the existing optional seal input; the schema transfer does not strengthen it or narrow absence into a failure.
