# @rc312/opencode-directorate

## 0.9.0

### Minor Changes

- 2991216: Run independent reviews on multiple OpenCode servers at the same time, even in the same repository. Servers coordinate startup maintenance and settings saves. Each review and session keeps one writer until pending commits finish.

  **Upgrading:** Stop older Directorate servers before upgrading. Keep each live review and its child sessions on the server that started it. On storage shared across hosts, a remote claim stays active until released. After a crash, retry on the original host to reclaim abandoned claims.

## 0.8.0

### Minor Changes

- Add an `auto` setting (and **Auto** option in `/directorate-configure`) to turn automatic Directorate review guidance on or off globally or per project.

## 0.7.0

### Minor Changes

- 6c43ef0: Record a schema `version` in settings files. Files without one still load, and a file from a newer version is refused instead of overwritten. Directorate 0.6.1 and earlier cannot read a file with a `version`, so update everyone who shares a project's settings before committing it.
- 6c43ef0: Convert flat settings to review profiles automatically after an update: the global file when OpenCode starts, and a project file when you open that project. Files are rewritten in place, keeping comments and effective settings. If Git tracks a project's settings file, the conversion appears as an uncommitted change.

### Patch Changes

- 6c43ef0: Save settings through a symlink by updating the linked file instead of replacing the link.

## 0.6.1

### Patch Changes

- Update the required OpenCode host and plugin API to 2.7.0.

## 0.6.0

### Minor Changes

- de67269: Configure named review profiles with independent scopes, budgets, panel seats and lenses. Generated settings include iterate, standard and deep-audit. Agents use configurable descriptions to choose a profile when the request has a clear match. Select a profile explicitly with `--profile`. Each review seals its complete profile for later use, including re-checks.
- 8630a30: Preview review scope and partitions with `--plan`. Check readiness before filing, record missing evidence against assigned findings, and carry investigation history into re-checks. Directives identify next checks and distinguish new findings from earlier decisions.

### Patch Changes

- de67269: Guide agents to use The Directorate for code reviews, merge readiness checks and re-checks after fixes, even when the user does not name the plugin. Agents can also consider an independent review of risky changes before handoff.

## 0.5.4

### Patch Changes

- Update the required OpenCode host, plugin API, and schema to 2.6.7. Target Desktop plugin contract 1.23. Effect remains pinned to 4.1.0.

## 0.5.3

### Patch Changes

- Update the required OpenCode host, plugin API, and schema to 2.6.6. Effect remains pinned to 4.1.0.

## 0.5.2

### Patch Changes

- Update the required OpenCode host, plugin API, and schema to 2.6.4. Effect remains pinned to 4.1.0.

## 0.5.1

### Patch Changes

- Update the required OpenCode host and plugin API to 2.6.1. Migrate Desktop settings to the new window plugin API. Effect remains pinned to 4.1.0.

## 0.5.0

### Minor Changes

- 2878271: Review staged, unstaged, or committed changes independently. Narrow any comparison with literal paths and exclusions, save named scopes, review whole files at a revision, or start a fresh comparison since a previous seal.

- 43e04ae: Save new settings in `directorate.jsonc` and preserve comments when updating settings. Existing `directorate.json` files continue to work in place.

## 0.4.2

### Patch Changes

- Support OpenCode 2.5.1 and its matching plugin and schema packages.

## 0.4.1

### Patch Changes

- Support OpenCode 2.5.0 with the host’s Effect 4.1.0 runtime.

## 0.4.0

### Minor Changes

- **Upgrade from 0.3.3.** Stop every OpenCode server running an earlier Directorate before you start this version. On first start, Directorate migrates the retained reviews in its state directory, and it rewrites legacy mode and budget keys in `directorate.json` when settings load. Migration is one-way: earlier versions cannot read migrated reviews or settings. If a stored record cannot be read, the state directory stays unmigrated: Directorate logs a warning and retries on every start until the record is repaired or retention removes it.

- **Review modes.** `default`, `code-quality`, and `full` are replaced by `iterate`, `standard`, and `deep-audit`, with no aliases. Saved settings and `budget_minutes` migrate automatically: `default` and `code-quality` become `standard`, and `full` becomes `deep-audit`. `iterate` is a new mode for fast passes over work in progress.

- **One lens per Auditor.** Each Auditor now takes exactly one lens, routed by the risk surfaces the change touches. The launch is refused before the subagent starts when its lens is missing, combined with another, disabled in settings, or not allowed in the mode. `iterate` allows correctness, security, performance, and impact.

- **Intent brief.** The requester's intent is recorded as a frozen intent brief. `directorate_seal` accepts an optional `intent` (goal, in-scope areas, exclusions, risk appetite, expected target, and external sources) and stores it on the seal, marking each claim user-stated or inferred. Re-checks carry the brief forward. Every Auditor, Seat, and Compliance launch receives the brief once, read-only and with no peer dossier entries, and the Directive heading reads it back.

- **Stage 0 intent check.** Before any dispatch, when a review is sealed, Directorate reads the sealed commits under a short deadline, together with the change's shape, the PR the target names, and any plan or spec paths in the request. It then formalizes the intent brief, adding inferred claims only to fill gaps and never over a stated exclusion. An Adaptive Confidence Gate lets a clear request proceed with no confirmation. It pauses Auditor, Seat, and Compliance dispatches once, only on a concrete conflict: a named commit outside the sealed range, a requested path or focus the change does not touch, a large subsystem the stated scope never mentions, or a large change with no bar. The new `directorate_intent` tool confirms the brief, and the Directive records the pause.

- **Risk cards and Advisory Notes.** `directorate_ledger_add` accepts an optional risk card: `impact` (broken-today, regression-risk, or maintainability), `trigger_realism` (proven-caller, boundary-input, or hypothetical), `blast_radius`, and `root_cause`. Pass the first three together; a `root_cause` without them is rejected. Before Compliance, a risk-budget gate merges a candidate into an open entry with the same anchor and root cause, and routes a claim below the mode's bar to Advisory Notes or drops it. Only verified entries become Verdict Findings. Advisory Notes never set the verdict and are capped at 3 in `iterate`, 8 in `standard`, and 20 in `deep-audit`. The Seat table's Confirmed column counts verified entries only.

- **Streaming Compliance in iterate.** In `iterate`, a broken-today card bound for Compliance reaches the Liaison the moment an Auditor files it: `directorate_wait` wakes and names every lead not yet in a Compliance run, so verification runs while discovery continues. A lead whose only Compliance run failed is offered again. An `iterate` review reads the snapshot its pass pinned, so an edit made after sealing no longer holds the filing for drift and is listed as the next delta to re-check.

- **Change Map.** The new `directorate_map` tool serves a sealed review as a ranked map: an overview of clusters, or one cluster's files, ordered by risk surface, public API, changed callers, and size, with the import edges between them. It covers a diff's changed files, or every sealed file of a repository or paths review, and records no reads. Above `DIRECTORATE_MAP_DISTILL_LINES` (1,500 by default), each cluster's summary is distilled by the host's text generation within 20 seconds, falling back to the mechanical summary; a distilled map is cached for its captured fingerprint. The seal result names `directorate_map` as the first read above that threshold, and `directorate_diff` below it.

- **Warm specialist launches.** On a host that can create sessions, each fresh single-lens Auditor or Seat starts in a child session seeded with one neutral prep per review pass: the intent brief, the Change Map overview, and the riskiest hunks, with no dossier entries. Launches on the same provider share its prompt cache, and each receives the intent brief once. Compliance, and hosts without session creation, start cold as before. Prep sessions and unclaimed forks are removed when the review is released.

- **Re-check lineage.** `directorate_seal` accepts an explicit `target` with `recheck` and reports when the target advanced. It refuses a re-check whose repository or image kind differs, or that would re-seal an unchanged literal commit after HEAD moved. Each pass records a lineage node with a content hash per sealed file. A re-check reads again only files whose hash moved, inherits receipts only for unchanged hunks, and marks an unchanged file caller-stale when a file it imports changed its exported signatures. The Directive splits coverage into fresh, inherited, context-limited, and excluded reads.

- **Directive relay.** The Liaison no longer retypes the filed Directive. `directorate_report`, and `directorate_wait` on a reported review, return a marker line, `<directorate-directive seal="…" />`, that the Liaison ends its answer with. Directorate replaces the marker with the filed Directive in the Liaison's result before its caller reads it. A marker quoted inside a relayed Directive stays text.

### Patch Changes

- Settle subagent runs that OpenCode finished when Directorate missed their end event. `directorate_wait` checks the host on entry and every 15 seconds, and `directorate_report` checks before its gates, so a missed idle no longer holds a wait until lockdown.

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
