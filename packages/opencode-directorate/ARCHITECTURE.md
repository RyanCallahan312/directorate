# Architecture

Directorate organizes its Effect Schema–first model into vertical slices. `Seal` and its ledger form the Review aggregate. Each concern owns its field group, and writes run through one Review actor per seal. The TUI runs the Effect settings wizard locally. Desktop requests the next dialog through the stateless `step` RPC, which replays answers against the initial snapshot without writing. Only `write` saves the draft after checking the previous settings.

[`src/AGENTS.md`](src/AGENTS.md) defines the modeling and EffectActor rules, with [working source examples](src/AGENTS.md#live-recipes). [`THEME.md`](THEME.md) defines the product voice.

## Slices and dependency bands

| Slice | Band | Owns |
| --- | --- | --- |
| `index.ts`, `composition.ts` | Root | Host registration, Layer composition, and Station startup |
| `gui.ts`, `tui.ts`, `rpc.ts` | Clients | TUI wizard, Desktop window adapter and settings RPC contract |
| `exclusions.ts` | Shared kernel | Secret path withholding, dependency directories, and scope matching |
| `review/` | Workflow | Review lifecycle and closing epilogue, Window, Custody, Binding, Observer, and Review bureau |
| `agents/` | Feature | Agent definitions, role rights, access checks, and phase copy |
| `dispatch/` | Feature | Subagent launches, settlement, panel seats, and `directorate_wait` |
| `ledger/` | Feature | Dossier findings, verdicts, notes, and ledger tools |
| `report/` | Feature | Protocol gates, Directive verdict and rendering, and filing |
| `settings/` | Feature | `directorate.jsonc` schema/store, configure wizard, tool, and RPC |
| `seal/` | Aggregate | `Seal` root, Containment, target capture/freshness, coverage, and read tools |
| `records/` | Seam | Repository, pair journal, artifacts, retention, export, and server lease |
| `platform/` | Seam | Git, Host adapter, claims, session hints, Mailroom, Pump, Activation, and Station |

```mermaid
flowchart TD
    Root["index.ts · composition.ts"] --> Review["review/"]
    Review --> Features["Feature band: agents/ · dispatch/ · ledger/ · report/ · settings/"]
    Features --> Seal["seal/"]
    Seal --> Records["records/"]
    Records --> Platform["platform/"]
    Clients["gui.ts · tui.ts · rpc.ts"] -.-> Primitives["Schema primitives"]
```

All slice directories sit directly under `src/`. The diagram shows the dependency bands for slice entries; an entry or internal module may import its own slice, a primitive, or the named entry of any lower band. The five features are siblings; features may share primitive data and the Seal aggregate, and Review composes their capabilities. Every slice has two public surfaces:

| Surface | Contains | Import rules |
| --- | --- | --- |
| Schema primitives | Branded classes and IDs, tagged unions and errors, defaults, and pure policy | Other primitives, `effect` and its subpaths, and `@opencode/plugin/rpc` |
| `<slice>/<slice>.ts` | Named exports of capabilities, Layers, registrations and selected operations | Imported by higher bands and composition; internal files belong to their slice |

Keep Host types and both machine runtimes out of primitives. The GUI and TUI clients depend on settings primitives and RPC; the settings client runs Effect at the host Promise boundary. `seal/record.ts` imports primitives for the field groups it composes. A field-group module that needs to describe the entire `Seal` may import its type; value imports must avoid initialization cycles. Tests may import internals directly.

Composition builds Layers in the activation Scope, registers the host surface in catalog order and starts Station. Host callbacks use the plugin's captured services while preserving unrelated invocation context. `composition.ts` supplies the Node platform recipe. The plugin adds disk claims to the process claims used by standalone library tests.

### Ports point up

Declare each upward port in the **consumer slice** that actually needs it (avoid pooling higher-slice ports in `seal/sessions.ts` when adding or refactoring capabilities); composition provides it. Use a service for I/O or state and a registration parameter for a callback produced at registration.

| Port | Declared in `src/` | Bound in `src/` | Responsibility |
| --- | --- | --- | --- |
| `ReviewDoor` | `seal/sessions.ts` | `review/bureau.ts` | Guarded mutations, posts, filing, abandonment and committed reads |
| `SessionRouting` | `seal/sessions.ts` | `review/bureau.ts` | Authoritative lookup for tools and the tap, hinted lookup for hooks |
| `ReviewObservation` | `dispatch/ports.ts` | `review/bureau.ts` | Committed seals and phases |
| `LaunchOrigins` | `dispatch/ports.ts` | `review/bureau.ts` | Register and consume launch origins |
| `ActiveSeal` | `records/active-seal.ts` | `review/bureau.ts` | Active seal and directory, quiesced export, live-writer protection for retention |
| `SessionMarkers` | `review/session-ports.ts` | `review/bureau.ts` | Read, write and conditionally clear host instruction markers; Binding serializes clears |
| `StationDuties` | `platform/station/duties.ts` | `index.ts` | Lease, boot cleanup, stream subscription and event application; `acquire` runs in the caller-owned Station lease scope |
| `ActivationAdmission` | `platform/host/services.ts` | `platform/station.ts` | Gate host tools, hooks, commands and settings RPC on Station admission |

The Review tool registration takes `registerReport().abandon` as a callback; it files the prior seal during replacement through `ReviewDoor.abandon`.

## Live machines

Use `@xstate/effect` `EffectActor` for long-lived lifecycles with concurrent external events, timers, parallel regions, or cancellable multi-phase states (never implicit boolean flags or manual state loops). Use plain Effect (`Effect.gen`, `Semaphore`/`keyedLock`, `Ref`, `Stream`) for single-step, linear, or mutex-serialized workflows with no concurrent event protocol.

Seven live machines use `createEffectActor`. All have Schema-backed protocols, registered invokes and a Scope owned by their lifetime. The `settlement` machine in `dispatch/machine/machine.ts` is pure: each step restores one stored Dispatch run, applies one piece of evidence, and returns a result for the Review door to commit.

| Live machine | Location under `src/` | Lifetime and responsibility |
| --- | --- | --- |
| `stationMachine` | `platform/station/machine/machine.ts` | Per activation: lease, boot, live event tap and tool/hook gate |
| `activationMachine` | `platform/mailroom/activation/machine/machine.ts` | Per Mailroom: command admission, fence and family drain |
| `pumpMachine` | `platform/mailroom/pump/machine/machine.ts` | Per local family key: claim, hydrate, deliver, settle and stop |
| `holdingMachine` | `records/lease/machine.ts` | Per process holding of a lease file: placement, heartbeat, loss and qualified removal |
| `reviewMachine` | `review/machine/machine.ts` | Per live seal: capture, transaction and filing; window and frozen settings |
| `bindingMachine` | `review/binding/machine.ts` | Per active Binding key: start or recheck, retire the prior review and serialize marker changes |
| `observerMachine` | `review/observer/machine.ts` | Per observation: locate and follow committed views |

## Review, Binding and Observer

`/directorate-review` asks the session to dispatch a Liaison. `directorate_seal` starts containment or opens a recheck of a reported seal; a recheck creates a new seal and carries relevant findings and evidence forward. The review owns the Window and Custody. [`Window`](src/review/window.ts) classifies the budget phase, and [`Agent`](src/agents/agent.ts) determines what each role may do in that phase. Filing is explicit.

**Review.** The bureau composes writer registration, capture, the door, filing, settings, launches and observation. A new capture queues its work by request ID and commits the first seal and ledger as a pair before opening. Before that commit, Stage 0 ([`review/intent-stage.ts`](src/review/intent-stage.ts)) reads the sealed commits under a deadline, freezes the intent brief and runs the Adaptive Confidence Gate; a concrete conflict or explicit `--plan` reserves the execution budget behind a 30-minute confirmation deadline. The door blocks review work while the owner can preview the inventory. `directorate_intent` verifies the selected target before committing confirmation and the new execution window together. Partitions are stable views over the sealed regions, each with its original reader and coverage obligations. A restored writer uses `Records.open`, which returns a seal, ledger and store version. In `open`:

- `work` serves the queued transactions and explicit `REPORT` and `ABANDON` requests. The Pump checks the stored version before offering a command. A change to the stored record is restored before the command proceeds.
- `window` tracks the budget boundaries using the Effect Clock. When the writer receives a new committed view or clock sample, it can reclassify the phase.
- `settings` shares a load and freezes the resolved settings line, including a successful absence. Direct `GET_SETTINGS_LINE` does not join the write queue; if unserved, the prefix can load settings within its hook deadline.

An explicit filing evaluates the gates. A hold can commit related evidence and answer the caller without closing the review. A successful filing publishes the report and its reported seal; the closing region runs the epilogue, serves the saved Directive and lingers briefly to answer outstanding launch lookups. The epilogue closes session associations and interrupts running children as applicable.

**Binding.** `binding:<sessionId>` serializes changes for a session. It validates the request and its prior review, captures the new seal, and abandons the prior one only after the new capture commits. Cancellation guards the steps before the pair commit. Binding publishes the marker and synchronizes hints for the new review; a marker failure does not undo the pair commit. A clear carries the exact old seal ID and compares before deleting the marker or hint. A clear arriving during another Binding operation queues behind it.

**Observer.** `directorate_wait` reads the admitted review and observes committed changes until its run ends, the budget moves on, or the review is reported. A local observer follows writer snapshots; an observer without a local writer subscribes to the change bulletin before reading Records, then reads on a bulletin or phase boundary. It can emit the same seal at a new phase. If the local writer stops, the observer locates again and can continue through Records; it never claims the writer. Observations expose current committed views, so intermediate versions can be coalesced.

## Seal, Records and features

**Review profiles.** Settings resolves a named profile under the global and project precedence rules. Binding uses it for both scope selection and review policy. Capture commits the complete profile with the seal, alongside the actual target, panel and time window after any one-run overrides. The Liaison reads the persisted profile even after a restart. A re-check copies the same profile and applies its re-check budget without a panel. Pre-profile records retain their stored mode and lens restrictions.

**Review selection.** `review/request.ts` owns the six presets. Binding resolves one explicit target or a preset (including names from settings) and composes its literal file selection. `seal/target.ts` interprets the stored selector as a diff or snapshot; revision resolution chooses exact tips, merge base, or a previous reported seal. `baseSha` is the immutable commit backing the comparison, not necessarily the complete old image. `seal/images.ts` pins selected index entries by mode and object ID and copies their bytes through `CaptureArtifacts`, without writing to Git. `baseSigs` and `base/` overlay the backing commit for an index or historical baseline. `sigs` and `snapshot/` hold the mutable destination's changes relative to the index for unstaged comparisons, or the backing commit otherwise. Closing fingerprints and filing observe the same selection. A fresh comparison since another seal copies its baseline into its own generation; only a re-check carries receipts or findings.

**Seal (Containment).** `Seal` owns the root invariants, target ends, captured regions and coverage. Worktree capture validates the closing fingerprint and retries drift; commit comparisons use pinned ends. Raw Git records provide path identity; patch sections determine region geometry. Withheld entries have stubs. Coverage records receipts only for complete regions actually shown, with the owner's receipt separate from those of other readers. Each capture records a lineage node (`seal/graph.ts`): per-file content hashes, exported-signature hashes and import edges between changed code files. A re-check refuses to carry reads across a different repository or image kind, or over a literal commit pin after HEAD moved; it inherits receipts only for unchanged hunks, marks them inherited until the owner reads them again, and reads unchanged callers of a moved signature fresh. `Records.lineage` walks the stored nodes back to the lineage root. An `iterate` review files over an edit made after its snapshot was sealed without a drift hold: the Directive lists the moved files as the next delta for a re-check. The read, diff, list, grep, history and coverage tools belong to this slice. `directorate_map` queries the seal's Change Map (`seal/map.ts`), the Diff-Graph as an external store: every file the review reads (a diff's changed files, or every sealed whole file of a repository or paths review) ranked by risk surface, public API and mapped callers, each in exactly one cluster. Above `DIRECTORATE_MAP_DISTILL_LINES` (1,500 lines by default; the seal result names the map as the first read above the same setting) each cluster's summary is distilled by one stateless `experimental.generate.text` query through the `HostGeneration` port, at most `IO_CONCURRENCY` at a time and each bounded by a deadline; a host without generation, a failure, or a timeout keeps the mechanical summary. `ChangeMaps` keeps the map per captured fingerprint in a bounded `Cache` of the last eight: concurrent queries share one build, and only a map it distills reads the sealed patch.

**Records.** Records owns the state root, files, pair journal, report publication, discovery, retention, archives, export and server lease. Once `commit.json` records a seal/ledger pair, reads treat that pair as authoritative even before both files are replaced. A later write applies the committed journal in order; an interrupted application can be completed without repeating the original operation. Capture artifacts use generation-specific paths; the authoritative seal selects the generation. Retention consults `ActiveSeal` so it cannot remove a review with a live writer. Export copies the committed artifacts while its review is quiesced. The Station's boot duty first migrates retained records to the current stored layout (`records/migrate.ts`): under the boot permit and a claim on each review, it rewrites legacy seals and pending journals atomically and stamps the root once every record migrated.

`Records` serves committed seal, ledger, and version reads. Dispatch wait uses it for the ledger; Dispatch and Report use `ReportReader` for filed Directive text. `RecordCommit` belongs to the Review door and the initial capture job. Initial capture also uses `RecordCreation` to reserve the new record directory and clean up a failed attempt before the first commit. Report publication is internal to the Records commit of a filed revision. `RecordSettlement` lets `ActiveSeal.quiesced` finish any pending pair journal under the Review command guard before export copies it. `CaptureArtifacts` and the settings compare-and-swap through `SettingsStore` remain separate capabilities.

**Agents.** Agent schemas and instances own the role vocabulary, phase orders, rights and display copy. Which agent runs a given assignment belongs to Dispatch. Permissions and the request prefix use the available budget; an unconfirmed Directorate review fails closed. Hook routing uses hints and deadline-bounded reads; `SessionRouting.active` permits a store scan and is for tools and the tap.

**Dispatch.** Owns runs, seat assignments, follow-up identity, failures and `directorate_wait`. Subagent hooks and live session events submit updates through `ReviewDoor.post`. Settlement requires event evidence for the relevant run, session and inbox message, or the host's own record: `directorate_wait` (on entry and every 15 seconds while it follows) and `directorate_report` (before its gates) read each running fresh run alone in its session under the hook deadline, and settle it through the door when the host records an execution of its session that started since the run and ended strictly later as succeeded or failed. Follow-ups and shared sessions settle only from their own events. Launch origins are consumable; lookup can use a local writer or bounded native hints without claiming a writer. The launch hint is process-local; durable run state stays on the seal. Each Auditor run binds exactly one lens its review's mode permits (`review/routing.ts`); the launch hook refuses a missing, bundled, disabled, or out-of-mode lens before the child exists. Warm launches: on a host that can create sessions, `dispatch/prep.ts` freezes one neutral prep snapshot per review node (the seal at one captured fingerprint): the intent brief, the Change Map and the riskiest hunks, built from the seal alone so no dossier entry can reach it. The launch hook then runs each fresh Auditor or Seat in a child of the Liaison that starts with that byte-identical prefix (which then carries the intent brief in place of the assignment; a launch that is not seeded gets the brief in its assignment), through the host adapter's `SessionForks` port: a native `session.fork` of a prep session once the host offers one that forks into a child of the caller, otherwise `session.create` plus a `session.synthetic` prefix. Each review's prep lives in a Scope forked from the activation's, registered before any host call; one review's prep never waits on another's. The Review epilogue releases it: forks no run claimed and every prep session are removed, and a prep session or fork still being created when it runs is removed as soon as it exists. An activation that closes first removes the prep sessions and leaves the forks. A Compliance assignment binds its entries and their decision revisions to the launch call. A timed-out registration cannot issue a bound prompt; the writer withdraws the unclaimed launch. Streamed leads (`seal.leads`) wake `directorate_wait` while discovery continues.

**Ledger (Dossier).** Owns `Ledger`, findings, verdicts and notes, with named transitions and role-based decision authority. Compliance may return a checked but undecided entry or mark it unreached. A return is tied to a seal, call, session, entry and revision; it changes neither the verdict nor the filing obligation. Findings carried into a recheck retain their verdicts and investigation history. The owner’s readiness view and wait summaries derive work from a committed seal and ledger pair. A finding's status uses one class with common fields.

**Report (Directive).** Owns gates, verdict and rendering. `directorate_report` and explicit replacement abandonment reach filing through the Review door. A passing report publishes `report.md` and the reported seal; the closing Review runs best-effort session cleanup. Once filed, `directorate_report` and `directorate_wait` hand the Liaison the Directive with its marker line, `<directorate-directive seal="…" />`, to end its answer with. Report's session hooks relay the filed Directive from `report.md` in place of that marker when the caller's model reads a Liaison's result, only for a reported seal that Liaison owns, so no model types the Directive out on its way to the caller.

**Settings.** Owns `directorate.jsonc`, scope precedence, GUI-safe editing and RPC, and the server-side `SettingsStore`. Saves share process-wide and on-disk permits per canonical path and refuse a stale edit. The RPC passes the Station gate. Settings resolves request overrides before project and global values, then uses each owning slice's defaults. Loading a pre-V2 file migrates its mode and budget keys in place (`settings/migrate.ts`) under the same permit as saves. After migrating records, the Station's boot duty calls `SettingsStore.upgrade` for the global file, then the activation's project file, to rewrite flat settings as profiles. A project file gets each profile its settings reach, so the effective settings do not change. A failure is logged and the flat file still loads. Files holding profiles carry a schema `version`, which the store writes and checks; `Settings` never contains it. A newer version is refused, not overwritten.

## Ownership

### One aggregate, one door

`ReviewDoor.mutate` submits a job to the single writer for a seal. `seal/door.ts` defines the writer, revision and guards; `seal/sessions.ts` loads and admits the request, stages the transition and persists its revision. A `ToolCall` applies participation or owner, lockdown and reported-seal guards. A `BackgroundWrite` can update an open seal and leaves a reported seal alone.

The staged result can change the seal, ledger, or both. A `FiledSchema` revision includes the report. Each field group is rebuilt through its owner's transition and the aggregate's `with<Group>` methods. A workflow may compose those transitions. `ReviewDoor.sealFor` and `read` expose the local committed view or Records without acquiring a claim; `read` also applies admission.

The job body and latch live outside actor context, keyed by request ID. The invoke takes the body once; cancellation can still reach its latch until the job finishes. A posted job belongs to the activation Scope. `afterHandled` joins its outcome callback if the caller needs the result. Interruption of that wait leaves the post owned by the activation.

### The composed record

`seal/record.ts` spreads and sorts the owned field groups to preserve the flat `seal.json` encoding and re-applies the Window invariant at the root. Legacy fields remain in the codecs where needed for round trips.

| Field group | Owner | Writes |
| --- | --- | --- |
| Containment and coverage | `seal/` | Open and capture pins, file geometry and regions; record shown regions and owner dispositions |
| Window and Custody | `review/` | Initialize the budget and owner, mark an interrupted or abandoned review |
| Dispatches (`children`) | `dispatch/` | Launch, claim, record delivery, settle and return runs through the pure settlement machine |
| Protocol and Directive | `report/` | Record gate observations, freshness and the filed verdict |
| Intent brief and gate (`brief`, `intentGate`) | `review/` | Stage 0 formalizes the brief and records any gate pause before the first commit; `directorate_intent` confirms a pause once; Dispatch appends the brief read-only to worker launches |
| Streamed leads (`leads`) | `ledger/` | Append broken-today candidates in `iterate`, high-impact candidates during discovery in other modes, and reopened duplicates |
| Findings and notes (`ledger.json`) | `ledger/` | File, verify, carry and annotate entries |

Records persists capture artifacts (`diff*.patch`, `snapshot*/`), the pair journal (`commit.json`), and the filed Directive (`report.md`). It also owns the state directory, the 31-day retention policy, server heartbeats, disk claims and exported ZIPs. Settings persists `directorate.jsonc` independently.

### Invariant W: commit, then adopt

An invoke that commits durable state finishes the commit and answers its caller in the same uninterruptible region. Host calls inside that region must be bounded; commands to another actor belong outside it. Before commit, the work can be cancelled. The invoke hands back only its committed outcome for the machine to adopt.

Closing the actor Scope can suppress `onDone`, while an already-started uninterruptible commit still completes. A later writer starts from the committed records. Persist the domain records directly and build fresh actors from them; persisted actor snapshots would restart in-flight invokes. The reply channel, rather than `sendAndAwait` admission or delivery of `onDone`, carries the command result.

## Multiple servers and activations

**Lease and Station.** Each server has a heartbeat under `.servers/<host>-<pid>/` in the selected state directory. Activations in one process share it. The holding actor refreshes it every 15 seconds and the last activation releases it after Mailroom drains. Losing that heartbeat fences and drains the writers, including commits that outlast the closer's 30-second wait. A live legacy `server.lease` at the root still puts a new server on standby. Boot takes a temporary permit for migration, settings upgrades and retention. Contending boots retry; Station admits tools after boot finishes. Tool admission waits at most 120 seconds; hooks use one 10-second deadline.

**Disk claims.** Before hydrating a writer, the Pump links the server heartbeat into `.claims/` under a unique name for the seal or session. It checks for competing claims after publication. Concurrent attempts can both back off. Maintenance takes a temporary claim in the same namespace and skips busy seals. Each scope unlinks only its own marker. A contender can remove a local marker when the owning PID is gone or when that PID has restarted with a later start time. A remote marker stays exclusive regardless of age: a local clock cannot establish that the other host has stopped writing. Live event delivery, session hints and the change bulletin stay local to the server running the review.

**Live tap.** Station's gated subscription routes events one at a time. On overlap, the latest subscriber on a Location handles its events; a bounded process-wide ring deduplicates events with IDs across Locations. The tap updates parent hints, handles Location shutdown and gives Dispatch at most 30 seconds per event. A failed or overdue handler is logged and the tap can continue. The stream resubscribes after five seconds on end or failure and processes events arriving on the new subscription. Boot runs Records cleanup once Mailroom reopens.

**Mailroom.** Each activation owns its Mailroom and registers Review and Binding keyed families. `ask` waits for the domain reply, `tell` for admission, and `post` starts activation-owned work with a completion callback. Direct sends reach a locally served actor without hydrating one. Closing fences the epoch, refuses new commands, drains every Pump, joins posted callbacks and releases scopes in order. Process-shared tables coordinate activations through Effect primitives (`Semaphore`, `Latch`, scoped `Queue` subscriptions); activation-owned Scope, Deferred and actor values stay local.

**Pump and claims.** The first demand for a local key installs a Pump. It acquires the process-wide and on-disk `review:<sealId>` or `binding:<sessionId>` claim before hydrating and publishes the actor only if that claim and activation are still valid. It admits FIFO commands one at a time, correlates them by request ID, and races a pending reply against writer stop. Contention returns a typed `ClaimContested`; a later request can acquire the key once the holder has stopped and released it. Releasing the claim announces on the change bulletin. The 30-second close cap bounds the caller's wait, while writer scope closure and release continue to completion.

### The ask DAG

| Caller | May wait on |
| --- | --- |
| Tools, commands and host adapters | Binding or Review through their ports |
| Station tap, through Dispatch | Review post outcome under the event deadline |
| Binding start | Review capture or retirement |
| Dispatch tools and hooks | Review through the door or observation ports |
| Review and Observer | No cross-family command waits |

Review closing submits a serialized marker clear to a running Binding without joining it. Binding may itself be waiting for Review retirement; joining its clear from Review would create a cycle.

## Tools, hooks, and commands

Tools, commands and settings RPC pass `ActivationAdmission`. Each tool registration declares the set of agents that keep it at lockdown; `ToolCatalog` supplies the same information to the Review door and request prefix. Explicit filing remains available to the Liaison at lockdown. `directorate_wait` can finish from a step that began before lockdown even though the prefix strips the tool from subsequent requests.

The Review prefix composes harness withholding, the frozen settings line and budget enforcement. Hints can resolve the local committed view immediately; the fallback reads the session or its parent's marker under the hook deadline. Dispatch registers the subagent tool hooks, and Station routes the live event stream to Dispatch. Keep registration order in `index.ts`; keep hook and tool implementations in the owning slices.

## Verification and placement

- The [event matrix](test/machine-checks/machines-matrix.test.ts) covers each live machine's events in reachable configurations. An unhandled event can be silently dropped even when dead-letter checks pass. Use explicit exemptions for impossible deliveries. Routing witnesses check state selection with stub effects, and protocol tests check admission, commit, reply and adoption against the real effects.
- [`test/contracts.test.ts`](test/contracts.test.ts) and [`test/surface.test.ts`](test/surface.test.ts) pin stored shapes and the registered surface. Use stored fixtures for legacy inputs and intentional encoded changes.
- `bun run lint` runs `directorate/module-boundaries` on `src/` imports and re-exports. It checks internal slice access, runtime entry dependency bands, and client runtime imports. Primitive eligibility is derived from imports and re-exports transitively; service and Layer definitions and runtime entries are excluded.
- `bun test/run.ts --suite policy` from the package root uses the resolved TypeScript project to check eager runtime cycles, facade back-edges and platform subdomain privacy. It also checks consumer-owned port bindings, data types at designated boundaries, client signatures, and the compiler machine inventory against these docs and `src/AGENTS.md`.
- The [root command ladder](../../AGENTS.md#fast-iteration-and-testing) covers verification; the [test guide](test/README.md) covers test styles and mutation controls.

### Where new code goes

Add pure data and policy beside the owning schema. Put a named service and Layer at a genuine I/O or state boundary. If an operation coordinates higher-slice capabilities, wire their ports at composition and keep domain behavior in its workflow. A new actor event belongs to its protocol; add the registered invoke, request admission and reply, selectors, and corresponding event-matrix and routing witnesses where applicable.
