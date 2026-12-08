# @rc312/opencode-directorate

## 0.3.3

### Patch Changes

- Support OpenCode 2.4.6 with the host’s Effect 4.1.0 runtime.

## 0.3.2

### Patch Changes

- Adopt `@rc312/oxlint-rules` 0.4.0 presets (`base`, `effect-strict`, and `effect-starter`) on Oxlint 1.97.0, removing vendored `anti-slop` and migrated local lint rules while expanding end-to-end sentinel coverage.
- Upgrade the repository's `effect-ts` skill references (`composition`, `data-boundaries`, and `ai-and-rpc`) and enable executable `ts test` example verification with per-fence unstable API permissions in CI.
- Harden contract tests with `src`-vs-test Effect compiler scope witnesses, `@effect/tsgo` version parity checks, and a single-`effect`-installation realpath contract across workspace and adapter dependencies.

## 0.3.1

### Patch Changes

- Support OpenCode 2.4.5 with the host's Effect 4.1.0 runtime. Pin the shared Node platform package to keep fresh installs compatible with Effect 4.1.0.

## 0.3.0

### Minor Changes

- **Upgrade from 0.2.2.** Finish active reviews and Ship workflows before upgrading. Stop every OpenCode server using the previous version, then start a fresh process. Previously filed reviews remain readable and exportable.

- **Temporary Ship removal.** `/directorate-ship` and the `directorate_seal` `ship` option are unavailable in `0.3.0`. After fixing findings, use `/directorate-review --recheck` to revisit a filed review.

- **Review workflow.** The `directorate_refresh` tool and the `directorate_seal` `resume` option have been removed, along with automatic wake-up, takeover, and deadline filing. Review deadlines are still enforced.

- **Direct package imports.** The package root now exports only the default plugin. `platformLayer` and `Platform` have been removed from the public API. The `./rpc` entry exports only `DirectorateRpc`. Derive the former `SettingsView` and `WriteResult` types from it if needed.

## 0.2.2

### Patch Changes

- Support OpenCode 2.4.4 with the host's Effect 4.1.0 runtime.

## 0.2.1

### Patch Changes

- Support OpenCode 2.4.3 with the host's Effect 4.1.0 runtime.

## 0.2.0

### Minor Changes

- **Upgrade note.** Stop every OpenCode server running an earlier Directorate before you start one with this version. Earlier versions do not honor the new server lease, so running the two side by side can write one review from two processes. Stored seals, ledgers, reports, and ship records are unchanged.

  - Run in one OpenCode server process at a time. A second server stands by: its Directorate hooks do nothing, every Directorate tool and command answers with `ServerElsewhere`, naming the server that holds the lease, and `/directorate-configure` there refuses to read or save the settings, naming the same server. It takes over within 15 seconds of that server exiting, or, for a server on another machine that crashed, once its lease has gone 90 seconds without a heartbeat. The lease is `server.lease` in the state directory; reviews no longer take a `mutation.lock`, and settings saves no longer take `directorate.json.lock`.
  - Give each open review, ship, and session change one live writer that serves its commands in order, instead of a lock retried on disk. A refresh or capture on a review queues the review's other writes (for up to two minutes) rather than failing them as busy, and `directorate_wait` wakes as soon as a run ends or the budget phase moves, instead of polling every second.
  - Each review keeps its own clock and checks for unattended work every 30 seconds, replacing the shared watchdog sweep: it still files a Directive past the deadline and its grace period, settles runs that ended while no plugin was listening, and wakes a stalled Liaison once.
  - Never send a recovery prompt again once OpenCode may have queued it without acknowledging it within 20 seconds. Continue such a review with `directorate_seal resume`, or let the deadline file its Directive.
  - Repair a review replacement or takeover that a crash interrupted between its two reviews, the next time the plugin loads in that worktree or the session starts a review. The repair note lives in `.bindings/` in the state directory, readable by your user only, beside an `epilogue.owed` note in a reported review's directory while its sessions are still to be closed; neither is exported.
  - No Directorate hook waits more than 10 seconds, whether on OpenCode, on plugin storage, on the local disk, or on a review or a ship, and none takes a review's writer from another activation or scans the stored reviews to answer. A hook answers from the review's live writer when it can, without waiting at all. When it cannot confirm a review in time, it errs toward the budget: a permission check whose caller OpenCode does not name in time refuses it, an Auditor, Seat, or other subagent dispatch from a Directorate session, whether or not the request names its agent, is refused with a message to try it again, and a Directorate agent's request, even one with no review yet, offers only the tools kept at lockdown, for that request alone, saying why (its changed tool list also invalidates the prompt cache for that request and the next). A subagent launch or result, or a session event, still waiting for its review lands in its turn; one that a plugin reload cut off before it reached its review is applied again by that worktree's next activation, never another worktree's, and one that fails, or whose worktree never comes back, is settled from OpenCode's own record, instead of holding up the session.
  - Keep a ship's queued session events across a plugin reload or a handover between worktrees, and keep the server lease until every ship write already handed to OpenCode's plugin storage has landed.
  - Tell the owner of an unattended filing, and the caller of a recovered review, once, even when a reload runs the filing's follow-up again.

## 0.1.3

### Patch Changes

- bfa02e6: Support OpenCode 2.4.2 with the host's Effect 4.1.0 runtime.

## 0.1.2

### Patch Changes

- **Upgrade note.** Earlier seal, ledger, and ship records may no longer load. Finish active reviews and ships and export any retained reviews you need with `/directorate-export` before upgrading. Start fresh reviews and ships after the upgrade.

  - Save the review seal and finding ledger together so an interrupted write cannot expose mismatched records. Review exports include only committed patches and snapshots.
  - Record subagent launches and session claims before acting on them. Restrict review tools and dispatches to recognized Directorate agents.
  - Correct changed-file status and line counts in review evidence. Surface capture, file-read, and Git history errors. Withhold binary installed dependencies and installed dependency files larger than 4 MiB.
  - Reload settings when the file changes during configuration and keep pending edits when a save fails. Report why settings reads or saves failed.
  - Reorganize the plugin around the review and ship workflows, with tests for OpenCode registrations, persisted records, and module boundaries.
