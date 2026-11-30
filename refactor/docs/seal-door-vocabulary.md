# Seal Door vocabulary

## Pure admission boundary

`seal/door.ts` describes the writer (`WriterSchema`), the transition result (`Revision`), and the decision or typed refusal (`admit`). It neither loads nor writes a seal. The host of the door supplies a loaded seal and `AdmissionFactsSchema`, then interprets the answer. At `sem-base`, `sessionsBase.admitted` read `ToolCatalog.keeps(writer.actor.agent, writer.tool)` for a `ToolCall` and supplied `true` for other writers. It sampled `budget(seal.window).phase` at admission, not at model-step start or enqueue. Only `decideToolAdmission` uses those facts. See [admission and commit](seal-sessions.md#door-admission-and-commit) and the [queued clock witness](seal-sessions.md#admission-clock-witness).

## Writer admission

The matrix distinguishes `SkipBody`, `RunReadOnly`, and `RunAndCommit`. On a reported seal, `BackgroundWrite` (including dispatch and unattended filing) and `RecoveryWake` don't enter their bodies. `ShipLink` is the exception to reported-seal immutability: it is admitted to commit even then; permission to write is not a promise that its body has a change to make. Reported `Takeover` runs read-only. The resume body, not `admit`, knows the actor and can answer with `ReviewConflict` directing the caller to the saved Directive or to `recheck`. At `sem-base`, that refusal is inside the `Takeover.make({})` transition in `workflow/review/binding.ts`.

For a tool call, reported status is tested before ownership, then lockdown. `reported: "shown"` runs read-only on a reported seal; `"refused"` yields `SealReported`. On an open seal, `"owner"` compares the actor's session with the current `seal.ownerSession` (including after takeover); `"participants"` skips that comparison and is **not** a membership check. The load-side attendance hint is only for open participants; it still hands the seal back for a nonparticipant. `"catalog"` enables the lockdown check: it refuses only while locked and only if `keeps` is false. `"exempt"` bypasses that guard. Neither caller mode nor lockdown can veto the reported read-only case.

`SealReported` keeps the seal ID and sets `autoReported` only when the stored flag is `true`; `NotOwner` keeps the seal ID and tool; `Lockdown` also keeps the agent so its diagnostic can direct a Liaison to report and another agent to hand off. These are refusals, not successful admission outcomes. See [the admitted W1e-P1 matrix](../admissions/policy.md) and [the live reported-door witness](seal-sessions.md#baseline-stage-read-and-page-evidence).

## Recovery wake

Reported-skip is the pure Door rule. Review owns interruption protection and the wake protocol. At `sem-base`, `bureau.ts` selected protection via `isRecoveryWake`: the inner stage and commit run uninterruptibly; the queued recovery write also selects the protected path. In `logic.ts`, `wakeOwner` rechecks eligibility, checkpoints the intent before calling the host, and returns an acknowledgement revision if admission is confirmed. The wait for confirmation is bounded; the detached send can outlive it. A sent wake is **not** guaranteed a recorded acknowledgement: an uncertain intent is never resent, and a later host-history read can confirm it. The writer tag alone guarantees none of this.

## Filing feedback

`ProtocolHold` carries the gate's message. At `sem-base`, `issueDirective` returns it inside `out` along with the Seal containing remembered gaps; the filing logic commits that revision before delivering the refusal. No report is published on a hold. A retry can pass a remembered gate, not necessarily all gates: `heldAfterFreshness` checks later gaps as well. `ProseSchema` carries the Liaison's separate optional strings for whether the approach fits (`approach`) and for the synthesis (`synthesis`) to finalization.

## Revisions and publication

`RevisedSchema` allows either or both of the seal and ledger, with no report text. An omitted side is not written. An empty admitted revision still obtains the Records version; “nothing written” does not mean “no store call.” `Revision<A>` couples either shape with the required `out` returned to the caller.

`FiledSchema` requires report text and a Seal, with no ledger payload. It does not refine `Seal` to require a reported one; the finalizer produces that seal. At `sem-base`, `Records.commit` routes a defined report to `publish`. That operation settles a pending pair journal, writes the epilogue marker, writes `report.md`, and then saves the seal, in that order. It is uninterruptible, not an atomic two-file replacement. The journal's ledger survives; a filing supplies no new ledger.

## Verification

The production edit removes only comments. Comparing the parsed non-comment tokens with `061144bef0eaf10b99d4cb3fa41c42c03490de10` verifies the exact signatures, guard order, codecs and diagnostic text. The ledger fingerprints the declarations and protocol sections; no shared test or proof was changed.

Use `bun run --cwd packages/opencode-directorate test:file --test-name-pattern '<title fragment>' <test path>`. The original `sem-base` source is `e6e803f37e77c69426cb72983c4c773f323b34c8`. For the Door matrix only, use `test/machine-protocol/policy/{review,fixtures}.ts` from `11dd2dc^` in the baseline archive; the candidate collects that matrix via `test/semantic-policy.test.ts`. The static matrix body fingerprint is `be37d17b9bec06ab900c6a9bc815d1298ef7b5d4d8cb30b5ffc99e9b00c3b691`; the pre-switch driver compares strings and the retained driver projects the named outcomes onto those strings.

Reused admissions: [W1e-P1](../admissions/policy.md) for writer and refusal precedence, [the 10,000-case equivalence](seal-sessions.md#admission-equivalence) for the named outcomes, [the real-store stage check](seal-sessions.md#baseline-stage-read-and-page-evidence) for body execution and writes, [the admission clock check](seal-sessions.md#admission-clock-witness) for queued callers, and baseline control `P2b` for the uncertain wake. The real-store stage and clock test bodies, respectively `58f6679ffcaaf99ad799b1ad3d5aec931934a82ac0b91ece36ea24738e86b77a` and `d316dc4717a64294b351919d4ce664c6bce56d3fbc21e439e24e5c5d9956df4f`, are unchanged across `061144b` and `eee3674`.

The original scope-close recovery test establishes the stored outcome in that schedule; changing the queued recovery write to use the ordinary interruptible guard did **not** fail it. The matched caller-interruption probe instead replaces the forked `Scope.close(scope, Exit.void)` with `Fiber.interrupt(writing)`, then closes the scope after release and join. This is a disposable baseline driver, not an edit to the shared test.

The six focused unmodified baseline drivers passed. For the three scratch adaptations described here (caller interruption, explicit filing retry assertion, and report-write failure), clean baseline runs passed before the mutation. Each mutation below matched one production site and failed the named assertion.

| Baseline test or probe | Single-site change | Observed failure |
| --- | --- | --- |
| `W1e-P1: Door` | Let `RecoveryWake` always write instead of using `quietly`. | `Door RecoveryWake`: `write` instead of `skip`. |
| `W1e-P1: Door` | Remove `call.ownerOnly &&` from the session comparison. | The open outsider's participant call returns `NotOwner` instead of `write`. |
| `a recovery-wake write runs to its end` with the caller-interruption probe | Pass `false` instead of `wake` to the queued `command`. | Reopened seal has `intent` instead of `woken`. |
| `standalone reviews resume the existing seal after a reload` | Return `current` instead of the confirmed `woken(...)` revision. | Stored `recovery.admitted` is `undefined`, not `true`. |
| `a gate that holds leaves it open`, with the second report captured in `Effect.exit` and asserted successful | Return the unmodified seal instead of `pushedBack(seal, remembered)`. | The remembered Coverage gap must allow this retry, but it returned `Protocol hold (Coverage)` again. |
| `a report published after an unsettled journal`, with `stoppingAt("report.md")` injected during publication | Swap the `report.md` write and `save(s)`. | The failed report still saves generation 2; the test expects generation 1 and the journal's ledger. |

Omitting only `publish`'s initial `settle` also survived the unmodified journal test: `save` settles again. The failure-at-report probe checks the actual publication order instead. All eight focused candidate tests passed, including the stage and clock checks.
