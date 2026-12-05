# Directorate: decide what the plugin should promise

**Proposed scope after review:** Keep evidence-gated review and explicit recheck. Retire `/directorate-ship` and in-place refresh. Keep parallel assignments with attributable results. Let OpenCode resume agents and subagents; Directorate is responsible for the integrity of the review they return to.

The [source audit](directorate-source-audit.md) measured 38,041 TypeScript lines. About 6,100 are in writer coordination, event handling, and the server lease, before counting recovery inside Review or Ship. Ship alone is 7,106 lines. These figures locate costs; they are not savings estimates. The [documented review workflow](packages/opencode-directorate/README.md#L35) and the [v0.2.0 recovery promises](packages/opencode-directorate/CHANGELOG.md#L17) explain the difference in scope.

## The boundary: OpenCode owns execution; Directorate owns evidence

A review is a **bounded job on one pinned target**. If OpenCode resumes the same lead or subagent, it can use the existing seal through normal tool calls, so long as the assignment and permissions still hold and the deadline allows the action. A reload alone is not a reason to abandon a review, restart its budget, or require a Directorate `resume` command. If OpenCode cannot resume the session, Directorate doesn't find a replacement or send a prompt; the user can start fresh. If a result never arrives, that obligation stays unresolved.

OpenCode 2.4.4 has its own [server restart path](https://github.com/anomalyco/opencode/blob/v2.4.4/packages/server/src/process.ts#L282) for [eligible sessions and background subagents](https://github.com/anomalyco/opencode/blob/v2.4.4/packages/core/src/session/execution/restart.ts#L676-L695). Its recovery is [at-least-once](https://github.com/anomalyco/opencode/blob/v2.4.4/packages/core/src/session/execution/restart.ts#L69-L84). Directorate should work correctly whether OpenCode resumes a turn, repeats a tool request, or doesn't resume that turn at all.

### What still has to recover

| Directorate responsibility | User-visible rule |
| --- | --- |
| **Committed review records** | A crash during a write leaves a coherent review. A resumed agent can read committed coverage, evidence, verdicts, and any filed Directive. Retrying a request after a lost response does not double-count evidence or file a second incompatible Directive. |
| **Review identity and deadline** | A returning session only has the authority of its recorded assignment on that seal. The old deadline still applies; another session cannot inherit authority just by naming the seal. |
| **Safe overlapping writes** | Reloaded instances or two servers cannot overwrite each other's state or file conflicting results. Keep write safety; drop the promise that a live writer will transfer its execution on demand. |

That is the recovery boundary. No Directorate-owned wake, adoption, event replay, session-history reconstruction, or background filing is needed to uphold it. The absence of a callback is not proof of success, failure, or cancellation.

| Keep | Reason |
| --- | --- |
| An actual pinned Git target, withheld sensitive files, and credits for evidence actually shown | Reproducible review evidence and honest scope are the product. |
| Independent verification with host-backed identity and evidence tied to this review | Different sessions or assigned seats must really be different. This is an authority check when evidence is submitted, not a mandate to reconstruct every session's execution. |
| Honest outcomes: complete, partial, stale, or interrupted | Missing proof can lower confidence; it cannot turn into a clean result. Filed Directives and committed evidence should survive ordinary restarts. |
| Parallel review where it improves the review, plus an explicit recheck after fixes | A blind panel and repeatable fix verification are reasons to choose Directorate. Neither inherently requires adopting a lost execution. |
| A hard budget, user control of edits, and safe writes | Expiry still stops new review work. A stale report cannot imply that later edits were reviewed, and a second server or worktree must not corrupt a review. |

## Session checks: separate authority from continuity

**Keep checking who is allowed to read, file, verify, or write.** An unrelated session cannot become a verifier merely by knowing a seal ID. Associate each contribution with the assigned role, review, and actual host session. For a required reviewer, only explicit, attributable evidence counts; generic idle status or a successful but unrelated turn cannot substitute.

**Track assignments and results, not execution history.** Waiting while a run is active is useful, but the review needs a known assignment and an attributable result, not a timeline of the session. An unknown result leaves a missing obligation. The lead may open a fresh assignment when appropriate and within budget or file partial. An existing child that OpenCode resumes can still submit valid work on its assigned seal. Session history, old idle events, summaries, and inbox state do not count as review evidence.

**Keep a hard deadline; narrow the deadline service.** Preserve the evidence already committed and block new review work when the budget runs out. Give a reachable lead a chance to file a qualified Directive. A warning can help the lead triage, but different rules for every stage of a dying run are optional. If the lead is gone, an interrupted record is sufficient; the plugin needn't wake it or complete the conversation on its behalf.

## Keep, narrow, or cut by user promise

| Today | Proposed next contract |
| --- | --- |
| Directorate can adopt, repair, and wake an interrupted review. | **Delegate execution recovery to OpenCode.** Keep normal tools usable by the same authorized session on its saved seal. Drop plugin-generated recovery prompts, takeover, and missed-event replay. Starting a different review or a recheck is explicit. |
| An unresponsive lead can have a Directive filed and notices delivered on its behalf. | **Narrow to honest status.** A lead that can still report can file partial. Otherwise show interrupted or expired on lookup; do not promise an unsolicited message or that a Directive will appear. |
| The plugin can move live writer ownership across activations and worktrees. | **Cut live ownership transfer.** Different worktrees can run independent reviews. A returning session can use the existing seal in its original context if the write is safe; only reopening saved review data is required. If a competing writer is still active, fail clearly rather than transferring it. |
| Upgrades can hand in-flight work between plugin versions without a restart. | **Cut mixed-version live continuity.** Require restart for an upgrade; keep filed Directives and old review data readable or exportable. A writable upgrade and a writable downgrade are separate decisions. |
| A live review can re-pin itself after the user edits its target. | **Prefer a fixed seal for the life of one review.** Report the drift and use an explicit recheck of the updated target. Keep evidence reuse across seals where still valid. This removes a second way to update the target; the trade is an extra step for users who edit mid-review. |
| Ship automatically keeps the edit session moving, including after interruption. | **Retire `/directorate-ship`.** The user or calling agent applies verified fixes and requests a recheck. The plugin owns the quality of that recheck, not the editor's next turn. |
| The plugin supports multiple settings and export interfaces. | **Defer peripheral cuts.** Keep one useful way to configure reviews and retrieve prior results. Revisit extra interfaces or archive breadth after the workflow scope is settled; they are smaller sources of complexity. |

### What the independent proposals agreed on

- **Opus 5.5** favored keeping the existing features, including a smaller Ship, while replacing automatic recovery with visible interruption and user-directed continuation. Its strongest case for retaining something is that one-command fixing is an advertised workflow, even if cross-restart automation isn't essential to it.
- **Gemini 4 Neon** favored the reviewer-first scope: retire Ship, make a changed target a new seal instead of refreshing a running review, and consider retiring the configuration wizard and full export. Its strongest point is that the normal review–fix–recheck workflow still works without a second turn orchestrator.
- **Plan after review:** Keep the shared evidence guarantees and take the reviewer-first scope. The user chose to delegate execution recovery to OpenCode rather than make reload force a fresh review. Leave ordinary settings and access to prior results in scope for now. The models' line estimates were speculative, and neither established how often users rely on the retired behaviors.

## What users should see

| Scenario | Expected result under the smaller contract |
| --- | --- |
| A normal review, blind panel, or requested recheck finishes. | It produces a Directive with the same evidence, coverage, verification and freshness bar. Panel speed and finding quality are checked on representative reviews. |
| A panel member or verifier never returns. | Missing evidence stays missing. A healthy lead can retry within budget or file partial. A previous session's idle or success event cannot be treated as the missing result. |
| OpenCode reloads or restarts and the same authorized session returns within its budget. | It can keep using the same seal and its committed evidence. Directorate neither wakes the session nor makes it start over. |
| OpenCode does not resume the lead, or the session cannot show its assignment. | Saved evidence is inspectable to authorized callers. No takeover or invented result. Start a fresh review if desired. |
| A write committed just before restart, but the caller didn't get a response. | A retry or read sees the committed outcome. Coverage or results don't get counted twice. |
| A deadline passes. | New review work is refused. A live lead can file a qualified report; an abandoned run does not pretend to have filed one. |
| Code changes during review or after a partial run. | The Directive is stale or partial as appropriate. Recheck explicitly on a new seal; reuse receipts or findings only where their supporting evidence is still valid. |
| Two worktrees or servers overlap. | Separate runs are isolated or the unsupported writer is clearly refused. Writes to the same run are denied or serialized safely, never transferred just to make the request succeed. Existing artifacts remain readable. |
| A user upgrades while an old Ship continuation is queued. | The upgrade path tells them to stop existing Ship runs and account for pending inputs in OpenCode before upgrading. The new plugin never queues another Ship turn or claims the old input was cancelled. Prior filed Directives remain available. |

## How to make the cut

1. **Confirm the recovery boundary in OpenCode.** Exercise a normal `/reload` and a managed-server restart during real lead and subagent work. Verify that returned sessions can use their assigned seal, that a repeat tool call stays safe, and that an unreturned result stays unresolved. Let OpenCode's observed behavior inform the contract; don't promise every execution is resumed.
2. **Protect the review's normal path.** Exercise a realistic multi-file review, a blind panel, and a recheck. Compare coverage, verification, stale handling, turnaround, and user intervention. If direct assignments can't sustain useful parallelism, reconsider that restriction without restoring missed-session recovery.
3. **Remove retired promises together.** Delete Ship and in-place re-pinning. Take out unattended wake and filing, reconstructing session history, event replay, and live handoff. Avoid retaining two product contracts behind a legacy recovery mode.
4. **Make upgrade expectations explicit.** A release with narrower continuity tells users to stop or finish live work and restart. Verify old filed reviews are still accessible and older unfinished work is never mistaken for a live successor. Test crash-safe committed data separately from workflow recovery. Explain the manual fallback in command output and release notes.
5. **Check the reduction at the product boundary.** Count the behaviors and failure branches that disappeared, and then check the code and maintenance effect. Keep outcome tests for pinned evidence, independent verification, stale/incomplete reporting, bounded work, ownership, and durable data. Replace tests for retired promises with tests for the new outcome. Don't spend a separate wave reducing file count if the workflow contract stays just as wide.
