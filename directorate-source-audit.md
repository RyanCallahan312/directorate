# Directorate source complexity audit

**Verdict: Directorate is oversized for an evidence-gated code reviewer. Its size is more understandable once unattended Ship, live reload and upgrade, cross-worktree ownership, and recovery from missed OpenCode events are treated as product features.** The biggest opportunity is to narrow which interruptions Directorate recovers from automatically. The recent refactor also made the implementation much more scattered without comparably increasing its behavior. That is a separate problem with a cheaper remedy.

This audit covers `packages/opencode-directorate/src/` at `c9c0267a` (`sem/integration`). Three parallel read-only investigations covered review and Ship, seal and records, and OpenCode integration. The synthesis cross-checked their findings against Git history, the static import graph, the declared host surface, and tests for representative behaviors. Tests were inspected as evidence of intent and coverage; they were not run for this audit.

## Size and where it sits

Directory names in this table are from the audited checkout. See the [current slice map](packages/opencode-directorate/ARCHITECTURE.md#slices-and-dependency-bands) for today's layout.

| Area | TypeScript files | Physical lines | What it owns |
| --- | --: | --: | --- |
| `workflow/review` | 80 | 8,506 | Opening, budget, refresh, recheck, custody, recovery and filing coordination |
| `workflow/ship` | 57 | 7,106 | Review–fix–recheck, turn attribution, pause/resume, recovery |
| `platform` | 90 | 7,103 | Writer runtime, event subscription, Git, subprocesses, host adapters |
| `feature` | 55 | 7,276 | Dispatch (2,312), settings (1,867), report (1,282), ledger (1,176), agents (639) |
| `seal` | 31 | 5,098 | Target resolution, pinned evidence, Git diff geometry, coverage and freshness |
| `records` | 32 | 2,567 | Durable records, retention, export, server lease |
| Root files | 6 | 385 | Registration, composition, GUI/TUI/RPC entrypoints, shared exclusions |
| **Total** | **351** | **38,041** | **32,573 nonblank lines** |

Counts include imports, schemas, and whitespace; they exclude tests, docs, build output, and bundled agent prompts. Three useful slices through the table:

- **About 6,100 lines implement the writer runtime, event subscription/replay, and server lease**: approximately 3,579 for Mailroom, Pump, activation, claims and associated tables; 1,494 for Station and its event tap; and 996 for the lease. This excludes most recovery inside Review and Ship. These are responsibility counts, not removal estimates.
- **Ship alone is 19% of the tree.** In a static value-import walk from all four entrypoints, excluding the edge from `index.ts` to the Ship entry removed all 57 Ship modules from reach and no others. This identifies a clean registration boundary; it does not count everything that could disappear after a product change. Review still has Ship-link code, the event pipeline has Ship-specific shares, and stored records have compatibility requirements.
- **The root is already lean.** Its 385 lines include the package entrypoints, a composition recipe, and exclusions. The server entry registers 17 tools, three server commands, eight hook registrations, four agents, one skill, one event subscription, and one RPC group with two methods. The GUI and TUI already share the editor flow. [Registration](packages/opencode-directorate/src/index.ts#L55) · [Surface fixture](packages/opencode-directorate/test/stored/surface.json) · [GUI](packages/opencode-directorate/src/gui.ts#L25) · [TUI](packages/opencode-directorate/src/tui.ts#L22)

## Two different kinds of growth

| Snapshot                                   | TS files | Physical lines |
| ------------------------------------------ | -------: | -------------: |
| `v0.1.1`                                   |       44 |         13,640 |
| Before the live-actor merge (`dc35cfc0^1`) |       90 |         19,749 |
| Live-actor merge (`dc35cfc0`)              |       98 |         26,794 |
| `v0.2.2`                                   |       98 |         33,408 |
| Audited checkout (`c9c0267a`)              |      351 |         38,041 |

**The runtime and hardening wave added the most code.** From just before the live-actor merge to `v0.2.2`, the tree grew by 13,659 lines; about 88% of that net growth landed in Review, Ship, and Platform. The earlier implementation already had sealing, verification, and Ship. It did not offer the same level of coordination and recovery. The [v0.2.0 release notes](packages/opencode-directorate/CHANGELOG.md#L17) describe what the growth bought: standby and takeover between servers, queued writes, interrupted replacement repair, bounded hooks, missed-event recovery, and no resends after uncertain prompt admission. The history attributes the growth to a wave of changes; it does not isolate how much each guarantee costs or show that XState itself caused the growth.

**The later refactor mainly changed how far a reader has to travel.** Versus `v0.2.2`, physical lines rose 14%, file count grew 3.6×, and median file length fell from roughly 175 to 77 lines. There are 131 files at 50 lines or fewer, up from 22. Static internal value-module edges went from 437 to 1,307. The checked-in registration surface is byte-for-byte identical to `v0.2.2`. Of the 4,633 net additional physical lines, about 3,227 are extra blank lines or static import/re-export lines. That estimate uses a lexical count of those declarations; the remainder includes changes to comments, schemas, and executable code. It is a measure of source layout, not a proof of behavioral equivalence.

There is a case for some of the smaller modules. The old Review Bureau and Ship logic were large, and extracting genuinely independent policy or lifecycle regions can make them easier to read. The counterexample is a one-use adapter in its own file that imports a schema table and a service to forward a single call. Count steps in the story a maintainer has to follow, rather than treating either large files or small files as the defect.

## What the problem actually requires

### 1. Trustworthy review is the differentiator

The [README](packages/opencode-directorate/README.md#L3) promises a pinned snapshot, explicit coverage, independent verification, freshness, and budgets. These require executable policy:

1. The Liaison starts a review and Binding commits the new seal before retiring the prior review. Git targets resolve to fixed inputs; worktree captures check that the tree hasn't drifted while being captured. [Binding sequence] · [Capture](packages/opencode-directorate/src/seal/capture.ts#L191)
2. Tools read pinned evidence. A coverage receipt is written for a complete region actually shown, with incomplete progress tracked separately. A disposition can account for a region, but skimming or skipping can leave the review partial. [Diff tool](packages/opencode-directorate/src/seal/tools.ts#L108) · [Coverage model](packages/opencode-directorate/src/seal/coverage.ts#L102) · [Host output-limit witness](packages/opencode-directorate/test/plugin-review/session.test.ts#L700)
3. Dispatch associates work with the correct child session or inbox item. The ledger ties findings to evidence and enforces who can decide them; a session cannot confirm its own finding. A blind panel adds separate run and coverage obligations. [Dispatch settlement] · [Verdict authority]
4. Report gates account for coverage, panel seats, active work, drift, and unresolved findings. The Directive can be partial or stale; it cannot silently treat those conditions as clean. A selective recheck carries forward receipts and findings only where their evidence still supports them. [Report gates] · [Recheck]

The Git and paging code is easy to underestimate. Sparse checkout, assume-unchanged edits, or a staged deletion recreated on disk can yield the wrong set of changed bytes if capture is reduced to one ordinary `git diff`. Stable region identity and output limits matter because coverage is a claim about what the reviewer was shown. The [capture fixtures](packages/opencode-directorate/test/review-capture-suite/review-capture.test.ts#L252) exercise those cases. Likewise, a [journal-only first commit](packages/opencode-directorate/test/records-store/records-journal.test.ts#L123) is concrete evidence that interrupted persistence needs a recovery rule: the new seal and old ledger can imply different review outcomes. These are poor first targets for deletion.

### 2. The host imposes constraints; Directorate picks the service level

OpenCode scopes each plugin activation. A new graph can become routable while a previous graph is still in use, and plugin storage is namespaced by plugin ID, not by activation. The plugin event stream is live and exposes no replay cursor. These are real constraints on a plugin that accepts writes or queues external work. See the pinned OpenCode source for [activation](https://github.com/anomalyco/opencode/blob/v2.4.4/packages/core/src/plugin.ts#L61-L93), [Location invalidation](https://github.com/anomalyco/opencode/blob/v2.4.4/packages/core/src/location-services.ts#L183-L199), [plugin storage](https://github.com/anomalyco/opencode/blob/v2.4.4/packages/core/src/plugin/host.ts#L718-L744), and [event delivery](https://github.com/anomalyco/opencode/blob/v2.4.4/packages/core/src/bus.ts#L726-L779).

With the current design, **Station** owns the lease and the host event stream. **Mailroom** manages command admission and shutdown for an activation. A **Pump** queues commands and holds one writer claim for a review, ship, or session custody change. The aggregate actor performs the operation and owns the durable result. Optional observation follows a committed review for callers such as `directorate_wait`. The package defines eight live machines plus Dispatch's one-step pure chart. [Runtime ownership](packages/opencode-directorate/ARCHITECTURE.md#L678) · [Machine inventory](packages/opencode-directorate/src/AGENTS.md#live-machines)

Three distinctions are worth preserving in any smaller implementation:

| Distinction | Why it matters |
| --- | --- |
| **Command admitted vs. write committed** | An actor can acknowledge admission and still fail to write. A stopped actor does not receive its completion transition. Commit, reply, and in-memory adoption must reflect the same durable outcome. [Commit rule](packages/opencode-directorate/ARCHITECTURE.md#L754) |
| **Caller timed out vs. writer relinquished authority** | A host storage write may still land after the caller stops waiting. The incumbent must retain authority until that write settles. [Late-write witness](packages/opencode-directorate/test/ship-lifecycle/ship-landed.test.ts#L77) · [Claim release](packages/opencode-directorate/src/platform/pump/release.ts#L3) |
| **Current host history vs. an event no longer available** | Some missed events can be inferred from host history; some carry inbox evidence history cannot reconstruct. A recovery redesign must say what it does when it cannot prove which input ran. [Replay and gap handling](packages/opencode-directorate/ARCHITECTURE.md#L783) |

The host does not require automatic transfer to a different worktree's activation, exact mixed-version hot overlap, or automatic advancement after a missed completion. Directorate supports those deliberately. A smaller system could refuse a foreign write until ownership drains, require a restart for an upgrade, or pause a workflow rather than infer progress. Each is a product choice with a user-visible change. The [cross-worktree handover witness](packages/opencode-directorate/test/plugin-lifecycle/review-actor-handover.test.ts#L26) and [mixed-version upgrade tests](packages/opencode-directorate/test/reload-overlap.test.ts#L82) show what users can do today.

### 3. Ship is an automation product in its own right

The core loop sounds simple: review, fix verified findings, and recheck. The implementation has to know whether the _exact input_ was delivered and successfully executed, whether a user took over, whether a newer edit made a queued plan obsolete, and whether the latest durable Directive is clean and current. A render or a generic session-idle event is not proof of execution. The submission path saves intent before contacting the host and must not blindly resend after an uncertain admission. [Next-step policy](packages/opencode-directorate/src/workflow/ship/step.ts#L246) · [Submission](packages/opencode-directorate/src/workflow/ship/effect/submitted.ts#L59) · [User input supersedes automation](packages/opencode-directorate/test/plugin-ship/core.test.ts#L442)

Those checks pay for themselves even if Ship only runs uninterrupted. The cost worth reconsidering is proving enough about a previous activation to **continue automatically**. The [missed-completion test](packages/opencode-directorate/test/plugin-ship/reload.test.ts#L84) illustrates the exact contract: the fix ran, the plugin missed the completion, and the next activation starts the recheck anyway. A weaker, safe contract would surface the saved state and wait for `resume`. This would still need a way to settle or neutralize a previously queued continuation and prevent duplicate prompts.

## What can be simplified without dropping a product promise

| Candidate | Evidence and constraint | Expected payoff |
| --- | --- | --- |
| **Narrow Records' write interface.** | `Records` exposes direct `save*` and `settle` operations alongside `commit`; the audit found no production uses of those direct methods. Export quiescence needs the explicit journal-settle operation. Filing also settles the journal before publication and again through the generic save path. Keep the report/marker/seal order and pair-recovery outcomes. [Repository](packages/opencode-directorate/src/records/repository.ts#L65) · [Publication](packages/opencode-directorate/src/records/publication.ts#L12) · [Export quiescence] | Smaller write surface and less work in a normal filing. |
| **Avoid no-op coverage writes.** | A page that records no new receipt or offset can still rebuild the aggregate; the caller uses reference equality to decide whether to persist. Preserve first receipts, partial progress, and reporting constraints; verify an unchanged page doesn't replace the file. [Marking](packages/opencode-directorate/src/seal/coverage.ts#L102) · [Write decision](packages/opencode-directorate/src/seal/tools.ts#L108) | Less disk churn; a small code change. |
| **Co-locate forwarding invokes.** | Nine Pump adapter files total roughly 103 lines and forward through `PumpDesk` to a binding table. Ship's `attribution` and `recovery` files also wrap the same proof reader with the same mapping. Group by command delivery or writer lifetime; retain distinct names and schemas where they express different contracts. [Pump adapter](packages/opencode-directorate/src/platform/pump/effect/answer.ts#L7) · [Pump bindings](packages/opencode-directorate/src/platform/pump/runtime.ts#L262) · [Ship attribution](packages/opencode-directorate/src/workflow/ship/effect/attribution.ts#L7) · [Ship recovery](packages/opencode-directorate/src/workflow/ship/effect/recovery.ts#L7) | Easier navigation first; modest line savings. |
| **Prototype one scoped worker for the Station event stream.** | Today each event crosses a stream actor, a numbered item table and gate, and separate marking/routing invokes. A serial pull worker could own subscription, gap handling, replay, and routing; the lease and admission gate could stay as they are. Preserve subscribe-before-gap, bounded backpressure, latest-activation precedence, Location-specific replay, and stop behavior. [Item gate](packages/opencode-directorate/src/platform/station/stream-items.ts#L5) · [Tap statechart](packages/opencode-directorate/src/platform/station/machine/tap.ts#L11) · [Replay tests](packages/opencode-directorate/test/ship-lifecycle/owed-events.test.ts#L294) | Potentially removes real coordination; needs a measured prototype. |
| **Consider a pure Dispatch reducer.** | Dispatch rebuilds a chart snapshot from stored status to apply a single event, without a live actor, timer, or invoke. A plain exhaustive transition could express the same allowed changes. Keep the generated evidence traces and call/inbox identity checks. [Adapter] · [Host-trace property tests](packages/opencode-directorate/test/dispatch-settlement.property.test.ts) | One less representation to follow; only a 244-line cluster before replacement. |

Further down the list: pass one parsed patch representation through capture instead of serializing and splitting it again, while keeping original Git statistics separate from withheld or displayed content. The implementation already distinguishes those for good reason. [Patch assembly](packages/opencode-directorate/src/seal/diff.ts#L159) · [Region construction](packages/opencode-directorate/src/seal/diff.ts#L332) · [Region rendering](packages/opencode-directorate/src/seal/region-page.ts#L178)

One storage question needs characterization before a larger cleanup: [the versioned read](packages/opencode-directorate/src/records/reads.ts#L89) retries a moving store but returns its last result when retries are exhausted. The [sustained-write test](packages/opencode-directorate/test/records-store/records-journal.test.ts#L681) advances the writer after each pair was read. That shows progress in that schedule; it does not establish what a reader sees if a write lands _between_ the two reads on every attempt. This audit did not reproduce a mixed pair. The distinction matters if a replacement is evaluated against a stronger reading of “consistent read” than the tests currently demonstrate.

## What can materially shrink only if a promise changes

| Change | What a user gives up | What should survive |
| --- | --- | --- |
| **Pause Ship after reload/restart until explicit `resume`.** | Unattended continuation after a missed completion or a previous activation. | The uninterrupted loop, saved progress, reassessment from the Directive, and safe handling of in-flight input. No duplicate admission or stale fixes. |
| **Remove the standalone Liaison wake.** | A stalled review will not get an automatic synthetic “continue” prompt. The probe and wake files alone total 289 lines before statechart and write wiring. | Manual resume/takeover, deadline filing, and reconciliation of completed children. Legacy wake data remains readable. [Current recovery witness](packages/opencode-directorate/test/plugin-review/recovery.test.ts#L323) |
| **Require explicit transfer after drain for a foreign writer.** | Another worktree cannot transparently take over a live writer on demand; it can read or be told where to continue. | One writer per aggregate, committed reads, bounded refusals, and commit-before-release. Ordinary host activation overlap still has to be safe. |
| **Require a restart on version change while retaining data upgrade.** | Seamless handoff between different plugin revisions inside one OpenCode process. | Clean restart, safe drain, interrupted-record recovery, and whatever upgrade/rollback support is explicitly retained. Existing native process slots remain a contract until the change takes effect. |
| **Retire peripheral capabilities only when the lost use case is acceptable.** | Examples: agent-driven settings writes, live dependency browsing, Git history tools, or full export generations. | Settings validation and precedence, sealed evidence, and any retained export guarantees. These cuts change working surfaces; they are not dead-code cleanup. [Settings tool] · [Export copy](packages/opencode-directorate/src/records/export-copy.ts#L39) |

The repository already separates **upgrade, downgrade, ZIP export, and hot overlap** in the [release pin](packages/opencode-directorate/test/release-pin.ts#L6). All four are currently supported against `v0.2.2`. Dropping hot overlap does not imply dropping existing data or rollback. Per the [compatibility rules](packages/opencode-directorate/test/PROPERTIES.md#L18), a dropped direction needs an executable restart, migration, or restore case. This is especially important if replacing the local journal with a transactional store: supporting both formats could grow the code before it shrinks.

## Recommended decision

First decide the outcome of one concrete scenario: **Ship's fix ran, OpenCode reloaded, and Directorate missed the completion. Should Directorate automatically recheck, or show the saved state and wait for `resume`?** If the primary product is trustworthy review, choose explicit resume. Keep safety checks and remove the obligation to reconstruct enough state to advance unattended. Then consider removing the standalone Liaison wake. These choices are narrower than replacing the actor runtime and give that runtime fewer exceptional paths to handle.

If unattended recovery is a primary product requirement, keep it and take the behavior-preserving route: narrow Records, co-locate the forwarding code, and measure the Station worker prototype against current outcome tests. Don't target an arbitrary line count or swap frameworks as a proxy for simplifying the product. Judge the result by whether callers still get correct evidence and durable outcomes, how many components a maintainer has to follow per operation, and how much coordination code actually disappears.

The size and history findings are measured. Proposed savings beyond the small named clusters are directional: they need a prototype or an actual feature cut. The audit did not establish how often users depend on unattended resume, cross-worktree handoff, or mixed-version overlap. That usage question matters more to the product decision than any code metric.

[Binding sequence]: https://github.com/RyanCallahan312/directorate/blob/c9c0267aa41d09ac7dd472138942064b8531114b/packages/opencode-directorate/src/workflow/review/binding/machine/changing.ts#L97
[Dispatch settlement]: https://github.com/RyanCallahan312/directorate/blob/c9c0267aa41d09ac7dd472138942064b8531114b/packages/opencode-directorate/ARCHITECTURE.md#L577
[Verdict authority]: https://github.com/RyanCallahan312/directorate/blob/c9c0267aa41d09ac7dd472138942064b8531114b/packages/opencode-directorate/src/feature/ledger/decide.ts#L154
[Report gates]: https://github.com/RyanCallahan312/directorate/blob/c9c0267aa41d09ac7dd472138942064b8531114b/packages/opencode-directorate/src/feature/report/gates.ts#L122
[Recheck]: https://github.com/RyanCallahan312/directorate/blob/c9c0267aa41d09ac7dd472138942064b8531114b/packages/opencode-directorate/src/workflow/review/lifecycle/recheck.ts
[Export quiescence]: https://github.com/RyanCallahan312/directorate/blob/c9c0267aa41d09ac7dd472138942064b8531114b/packages/opencode-directorate/src/workflow/review/active-seal.ts#L16
[Adapter]: https://github.com/RyanCallahan312/directorate/blob/c9c0267aa41d09ac7dd472138942064b8531114b/packages/opencode-directorate/src/feature/dispatch/machine/selectors.ts#L17
[Settings tool]: https://github.com/RyanCallahan312/directorate/blob/c9c0267aa41d09ac7dd472138942064b8531114b/packages/opencode-directorate/src/feature/settings/configure.ts#L136
