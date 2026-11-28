---
"@rc312/opencode-directorate": minor
---

- **Upgrade note.** Stop every OpenCode server running an earlier Directorate before you start one with this version. Earlier versions do not honor the new server lease, so running the two side by side can write one review from two processes. Stored seals, ledgers, reports, and ship records are unchanged.

  - Run in one OpenCode server process at a time. A second server stands by: its Directorate hooks do nothing, and every Directorate tool and command answers with `ServerElsewhere`, naming the server that holds the lease. It takes over within 15 seconds of that server exiting. The lease is `server.lease` in the state directory; reviews no longer take a `mutation.lock`, and settings saves no longer take `directorate.json.lock`.
  - Give each open review, ship, and session change one live writer that serves its commands in order, instead of a lock retried on disk. A refresh or capture on a review queues the review's other writes (for up to two minutes) rather than failing them as busy, and `directorate_wait` wakes as soon as a run ends or the budget phase moves, instead of polling every second.
  - Each review keeps its own clock and checks for unattended work every 30 seconds, replacing the shared watchdog sweep: it still files a Directive past the deadline and its grace period, settles runs that ended while no plugin was listening, and wakes a stalled Liaison once.
  - Never send a recovery prompt again once OpenCode may have queued it without acknowledging it within 20 seconds. Continue such a review with `directorate_seal resume`, or let the deadline file its Directive.
  - Repair a review replacement or takeover that a crash interrupted between its two reviews, the next time the plugin loads or the session starts a review.
  - Tell the owner of an unattended filing, and the caller of a recovered review, once, even when a reload runs the filing's follow-up again.
