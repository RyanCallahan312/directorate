# Platform entry

## Where the host ends and review policy begins

Use `platform/platform.ts` to reach Git, Worktree, Host, process identity, host-record readers, the keyed lock, and the OpenCode tool and hook adapters. The process-wide claims decide which activation may write. The Mailroom delivers work to that activation's actors; the Station determines whether the activation serves and routes host events. None of these decides what a review should admit or how its seal changes. Those decisions belong to the review workflow and the seal's door.

`nodeLayer` supplies local process identity, crypto and path services. It takes the filesystem and child-process spawner from the surrounding Effect context when supplied, falling back independently to their Node implementations. Supplying one does not replace the other. This lets the host or a test control those I/O boundaries without constructing a second application layer.
