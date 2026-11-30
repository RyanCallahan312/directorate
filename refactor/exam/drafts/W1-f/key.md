# W1-f: scoring key

Score each slice independently. Award one point per numbered criterion below, no partial credit within a criterion. Agents passes at **9/10**; Dispatch passes at **18/20**. A correct description using a new name earns the point. No baseline exam scores were measured in this audit.

### Agents — scoring

1. Q1: Names Liaison, Auditor, Seat and Compliance, and only Liaison dispatches the other three.
2. Q1: Normal permits all three, drain only Compliance, lock none; Liaison is not a covered child.
3. Q1: Known-role identity is exact; stored `Actor` has a session and can retain an arbitrary agent string.
4. Q2: Explicit caller wins; absent name uses bounded session lookup when needed; unknown covered caller is refused.
5. Q2: Distinguishes covered harness tool from child dispatch and other dispatch; known roles clear the harness role check, not all authority checks.
6. Q2: Distinguishes confirmed absence from timeout, and identifies retryable denial for a Directorate dispatch on timeout; no positive grant or seal write.
7. Q3: Outside callers lose only harness tools; normal/drain do not get lockdown shaping.
8. Q3: Locked and unconfirmed keep catalog tools but use distinct static notices; ticking footer is separate; actual host permission and door admission are not display policy.
9. Q4: Path/FS load Markdown, decode all bundled agents and skill before installing, and invalid files fail naming the file; no live Agents machine or persistent recovery state.
10. Q4: Host editors preserve overrides and install missing assets; `Sessions` supplies caller/review facts and `ToolCatalog` supplies harness/lockdown metadata.

### Dispatch — scoring

1. Q1: Assignment decodes only dispatchable roles; hook lookup has a safe unchanged-input fallback.
2. Q1: Review serializes fresh automatic Seat assignment; explicitly named models bypass it; continuation retains prior defaults and gets the exact call-marked prompt.
3. Q1: Explains the first-winner timeout and queued late registration without automatic assignment; failed save does not publish an origin or rewrite as a saved launch.
4. Q1: Ordinary bound child tool call prechecks possible resume, then recomputes it against the seal behind the door.
5. Q2: Creation links exact title/agent once; delete drops a hint; move and parentless creation do not settle runs.
6. Q2: Enqueue accepts marked user input only; delivery/cancellation correlate by inbox ID and session.
7. Q2: Distinguishes idle, success, failure, shutdown and user stop; identifies owner-only halt and Station’s ordered delivery.
8. Q3: Explains transient restoring, outstanding launching/running, completed, failed and final withdrawn; no live settlement actor, persistent snapshot or actor reply.
9. Q3: Ordinary matching end requires start-time correlation; idle cannot settle delivered follow-ups, and no end settles queued follow-ups.
10. Q3: Explains latest ordinary live failure revision and latest completed resume with cleared end time; record failure does not revise a completed run.
11. Q3: Return correlates by call, withdraws only on error while launching, and preserves same-session terminal evidence against `running`; a failed return wins there.
12. Q4: Result can bind a child missed by creation, only after the door outcome; missing hint falls back to the parent session’s review without origin validation.
13. Q4: Distinguishes durable child records, Review actor origins and bounded process hints; remote take does not take the writer.
14. Q4: Identifies interruption rather than adoption for a detected late child of a reported origin, including after replacement by a new review.
15. Q5: `Sessions.post` transfers ownership; waiting on `settled` observes after callback; no caller-deadline cancellation of the post.
16. Q5: Early tap failure reaches Station, late failure is handled by the post, and unheard failure can owe original evidence to that Location as well as marking reconcile.
17. Q6: Reads history/record and checks actual execution; skips missing evidence and unstarted or actively executing sessions; a begun orphan can fail.
18. Q6: Rereads history/record inside the Review door and compares busy/idle/last ID; exact promoted input uses the first later turn marker, not the session’s overall result.
19. Q7: Owner-only initial read, no work/lock fast paths; waits for a previously outstanding still-present run to settle, phase to change, or report, not handover or withdrawal alone.
20. Q7: `Sessions.observe` provides committed facts; `Records` provides the filed Directive or ledger; run summaries use session and start time, while the hook returns or mutates host data rather than committing it itself.
