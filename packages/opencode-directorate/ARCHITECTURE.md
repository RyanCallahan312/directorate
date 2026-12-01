# Architecture

`src/` is an Effect Schema–first model organized as vertical slices, with ideas borrowed from Domain-Driven Design, and run by long-lived `@xstate/effect` machines: four actors (the Station, and the Review, Binding, and Ship that each own an aggregate) and four smaller machines: the two of the Mailroom that front the actors (a Pump per aggregate key, and the activation), the process's holding of the server lease, and an observer per reader following a review. This document is the ownership map: which slices exist, what each owns, how they may depend on each other, which code may change which part of a review, and which actor is the one writer of each aggregate. `test/architecture.test.ts` holds the code to the mechanical parts of it ([Verification](#verification) lists what is and is not checked).

[`src/AGENTS.md`](src/AGENTS.md) holds the Effect mechanics (branded classes, tagged unions, decoding, numbers) and the rules for writing a live machine. [`THEME.md`](THEME.md) holds the voice. This file holds the shape.

## Three forces

Three constraints decide most of the shape.

1. **The seal is one stored record with many owners.** `seal.json` holds about 40 fields, changed by several concerns: what was sealed, who read what, the time window, who holds the review, which subagents ran, what the Directive said, and which ship loop the review belongs to. Its encoded shape is a compatibility contract and must stay flat. So the record is _composed_ from field groups that each concern owns, and every write goes through one guarded door.
2. **The settings GUI bundle must stay `effect`-only.** `gui.ts` and `tui.ts` run the configure flow in the app, not on the server. The desktop app supplies only `effect` and `@opencode/plugin/{gui,rpc}` (the terminal app supplies `@opencode/plugin/{tui,rpc}`). So the settings schemas, and every schema they reach, must be importable without pulling in a service, a host package, or a state-machine runtime.
3. **One server, one writer per aggregate.** OpenCode activates the plugin once per Location (worktree) and per private instance, a reload overlaps an old activation with a new one, and every activation shares the user's state root and OpenCode's plugin storage. So the Directorate runs in one OpenCode server process at a time (the server lease), and inside that process each aggregate (a review, a ship, a session's custody change) has exactly one live writer: a long-lived actor, claimed process-wide, that serves one command at a time and commits each write before it changes state.

The first two lead to one rule: **schemas live in primitive modules, which import no service.** The seal record and the GUI import primitives only; services and host-facing behavior sit in each slice's entry and internal modules. The third adds a second: **a lifecycle with phases (claiming, hydrating, serving, handing over, draining, standing by, filing, refreshing, waking, attaching, holding the lease, following a review across its writers, anything that must not happen twice) is a state of a live machine, and machines are internal modules.** There are eight, each hosted by `createEffectActor` and each drawn whole in the [atlas](src/statecharts/README.md): the Station (`platform/station.ts`), the Review, Binding, and Ship actors (`workflow/review/actor.ts`, `workflow/review/binding.ts`, `workflow/ship/actor.ts`), the Mailroom's Pump and activation (`platform/mailroom.ts`), the lease holding (`holdingMachine`, `records/lease.ts`), and the review observer (`observerMachine`, `workflow/review/bureau.ts`); the ninth `createMachine`, dispatch's settlement machine, is pure and rebuilt from a stored run for each step. `test/statecharts-conformance.test.ts` fails if `src/` defines a machine it does not list. No primitive imports `xstate` or `@xstate/effect`. What stays plain Effect is deliberate, each a single step, or a table of plain data, with no phase to come back to: a deadline on one call (a host read, an ask, a tap share, a hook's wait); a retry by schedule (`Effect.retry` or `Effect.repeat`: a capture's two retries when files change under it in `seal/capture.ts`, `Records.open`'s reads until the pair and its version agree, the lease's three placements, a Mailroom command's resubmissions: onto a fresh Pump three times at most and onto a rehydrated actor once, each its own budget); the pair journal a commit leaves for the next write or `Records.settle` to finish (`records/repository.ts`); the process-wide permits a ship's writes and the settings saves take turns on (`processLock`); the Claims table's handover promise; the process-wide tables of plain data every module copy shares (claims, hints, launch hints, what a stopped writer left owed, heard event ids, each Location's tapping activations, the owed events, the lease holding's users and its let-go mark), and the tap's replay of the owed events, one bounded pass at a time; one fiber of the activation's own for one command a hook or the tap posted, or for one bounded effect no caller waits for (Mailroom `post` and `detach`); a ship's set of plugin-storage steps still running, which its actor's scope joins; and the settings dialog's loops, which run in the app (`feature/settings/configure-flow.ts`).

## Layout

<!-- Generated by tools/refactor/layout.ts from the layout/ manifests. -->

```text
src/
├── index.ts                     composition root: builds the Layers, runs each slice's registration in order, owns the tool list and command transforms, wires slices to each other, and starts the activation's Station
├── tui.ts                       terminal host entry
├── gui.ts                       desktop host entry
├── rpc.ts                       package entry; re-exports feature/settings/rpc.ts by name
├── exclusions.ts*               shared kernel: withheld paths, dependency directories, scope matching
├── platform/                    process and host capabilities, and the OpenCode adapter
│   ├── platform.ts              entry: nodeLayer, Git capabilities, Worktree, Host, ProcessIdentity, host-record readers, keyed lock, claims, mailroom, station, tool adapter
│   ├── stored.ts*               Time · EpochMillis · Count · sortedFields · failInvalidSchemaValue
│   ├── error.ts*
│   ├── utf8.ts*
│   ├── hash.ts
│   ├── host-id.ts*              SessionIdSchema · MessageIdSchema · CallIdSchema: the host's ids, mirrored
│   ├── activation-id.ts*        ActivationIdSchema: the activation epoch for requests and membership
│   ├── git-command.ts           bounded Git invocation and exit interpretation
│   ├── git-history.ts           GitHistory: roots, refs, ancestry and merge bases
│   ├── git-listing.ts           GitListing: tracked, untracked and hidden changes
│   ├── github.ts                GitHub: pull request metadata and fetched-state probes
│   ├── hook.ts                  hook serving, bound services and supervision
│   ├── git.ts                   Git capability layers wired over one GitCommands service
│   ├── command.ts
│   ├── worktree.ts
│   ├── host.ts
│   ├── process-identity.ts
│   ├── host-record.ts           readHostSessionActivity · hostIdleMessages · hostLocationKey · hostMessageCreatedAt
│   ├── keyed-lock.ts            keyed permits, each key evicted when its last user leaves: keyedLock (one activation's: a key's hydration in the Mailroom) and processLock (every activation's in the process, on globalThis: a settings path, a ship's record)
│   ├── claims.ts                WriterClaims: authority, fencing, release and native handover; one process layer supplies all four capabilities
│   ├── claims-table.ts          native process slot for claims and session hints
│   ├── change-bulletin.ts       lazy process-wide change invalidation; native subscriber thunks
│   ├── session-hints.ts         non-authoritative session parent and seal hints
│   ├── writer-carryover.ts      native process slot for consumable launch hints, handover bodies and reconciliation marks
│   ├── retained-entries.ts      bounded insertion-recency updates for hints and carryover
│   ├── reply-channel.ts*        RequestIdSchema and each typed channel's reply table; the caller owns forget
│   ├── hook-deadline.ts         a hook's one deadline (asHook, beforeHookDeadline)
│   ├── mailroom.ts              one activation's Mailroom, KeyedActorFamily registration, and local telemetry
│   ├── activation/
│   │   ├── desk.ts              the activation actor's family drain capability
│   │   ├── effect/
│   │   │   └── drain.ts         join the registered family drains
│   │   ├── machine/
│   │   │   ├── machine.ts       the activation's command admission and drain lifecycle
│   │   │   ├── selectors.ts     activation readiness, quiescence, and drain completion
│   │   │   └── standing-down.ts stand-down drain and the latest reopen or suspend intent
│   │   ├── protocol.ts          activation command, internal drain-completion, and effect schemas
│   │   └── registration.ts      family drains, quiet probes, active submissions, and ingress closers
│   ├── mailroom/
│   │   ├── command-paths.ts     ask, tell, and root-owned post: command deadline, actual reply, and completion wait
│   │   ├── deadlines.ts         command, close, and writer flush budgets
│   │   ├── inspect.ts           process-native inspect@1 telemetry and quiescence probes
│   │   ├── keyed-actor-family.ts family protocol and per-key Pump registration, lookup, and drain
│   │   ├── local-family.ts      lookup, direct receipt, and eviction without starting a writer
│   │   ├── permits.ts           native process-wide keyed permit chains and registered-user counts
│   │   ├── posted-work.ts       activation-owned posted fibers, callback entry, and callback joins
│   │   └── request-failures.ts  typed request deadline, admission, writer stop, and contention failures
│   ├── pump/
│   │   ├── desk.ts              Pump runtime capability bindings
│   │   ├── delivery.ts          refresh, offer, cancellation, and settlement through a registered writer
│   │   ├── effect/
│   │   │   ├── answer.ts        race the admitted request's actual reply against writer stop
│   │   │   ├── attempt.ts       attempt to acquire the process claim
│   │   │   ├── flush.ts         tell a yielding writer, then bound its flush
│   │   │   ├── fresh.ts         check whether the writer needs to adopt authoritative evidence
│   │   │   ├── hydrate.ts       build and publish an aggregate after acquiring its claim
│   │   │   ├── idle.ts          wait for the aggregate's next admissible turn
│   │   │   ├── offer.ts         offer one envelope and observe delivery or admission
│   │   │   ├── stop.ts          close the actor resource and release its writer claim
│   │   │   └── wait.ts          wait for the incumbent holder's bounded handover
│   │   ├── envelopes.ts         one Pump's queued envelope bodies and attempt settlement handles
│   │   ├── handle.ts            one Pump's owner, resource scope, aggregate reference, and stop signal
│   │   ├── machine/
│   │   │   ├── claiming.ts      claim attempt and bounded handover retry routing
│   │   │   ├── hydrating.ts     publish the writer or settle startup failure
│   │   │   ├── live.ts          watcher delivery, FIFO admission, cancellation, and reply routing
│   │   │   ├── machine.ts       Pump root and setup
│   │   │   ├── queue.ts         queued request membership and removal
│   │   │   ├── selectors.ts     whether a Pump accepts, serves, or is quiet
│   │   │   ├── stopping.ts      requeue unserved envelopes and stop the writer
│   │   │   └── yielding.ts      requeue unserved envelopes and flush the old writer
│   │   ├── protocol.ts          the Pump's queue entries, attempt outcomes, and machine context
│   │   ├── pumps.ts             one family activation's registered Pump handles
│   │   ├── release.ts           resource closure, claim release, bulletin, unregister, then stop signal
│   │   ├── runtime.ts           the per-key writer and delivery operations invoked by a Pump
│   │   └── submit.ts            install, cancel, and retry independent per-envelope attempt budgets
│   ├── station.ts               Station installation and the admission gate for tools, commands and hooks
│   ├── station/
│   │   ├── duties.ts            lease, boot and tap ports, composed from host/workflow duties
│   │   ├── protocol.ts          lease outcomes, standby reason, tap verdict, and machine contracts
│   │   ├── lease-scope.ts       held grant scope owned under the Mailroom drain
│   │   ├── lease-effect.ts      acquire, watch, depose and drain an activation's lease
│   │   ├── boot-effect.ts       boot only after Mailroom reopens
│   │   ├── events-effect.ts     open a host pull and gate each item
│   │   ├── mark-effect.ts       mark the subscription gap before replay
│   │   ├── route-effect.ts      route a leased Location's next event
│   │   ├── replay.ts            bounded ordered replay of a Location's owed Review events
│   │   ├── stream-items.ts      activation-local event envelopes and pull gates
│   │   ├── tap-shares.ts        bounded Ship and Review shares with detached reconciliation on failure
│   │   ├── machine/
│   │   │   ├── machine.ts       Station activation lifecycle and composition of its three active regions
│   │   │   ├── boot.ts          Station boot region
│   │   │   ├── lease.ts         Station lease holding region
│   │   │   ├── tap.ts           Station stream region
│   │   │   └── selectors.ts     tool/hook dispositions and Station quiescence
│   │   └── taps.ts              process-wide subscription precedence for each Location's tapping activations
│   ├── heard.ts                 process-wide ring of heard host event ids
│   ├── owed-events.ts           process-wide queue of host events owed to each Location's tap
│   └── tool.ts                  bindHostAdapter · ActivationAdmission · DefineTool · ToolCatalog · actorFromToolContext · error → model text
├── records/                     review records: where they live, how long they stay, how they leave
│   ├── records.ts               entries for the Record, discovery, artifact, report, lease and export capabilities
│   ├── repository.ts            read and commit a review under the caller's authority
│   ├── record-files.ts          scoped same-filesystem replacements
│   ├── version.ts               equality over the seal, ledger, and journal stat observations
│   ├── retention.ts
│   ├── state-root.ts
│   ├── lease.ts                 multi-root server lease, acquiring the resolved default root first
│   ├── active-seal.ts           the ActiveSeal port (the Review bureau provides it)
│   ├── export.ts
│   ├── export-list.ts           project and worktree selection with cursor pagination
│   ├── export-tools.ts
│   ├── archive.ts
│   ├── artifacts.ts             generation-specific diff and snapshot files
│   ├── discovery.ts             enumerate review records and supply retention evidence
│   ├── export-copy.ts           copying committed artifacts while the review is quiesced
│   ├── export-sessions.ts       transcript and event log collection and acceptance
│   ├── journal.ts               the authoritative commit.json pair; apply in order and retire
│   ├── lease/
│   │   ├── effect/
│   │   │   ├── beat.ts          the holding's mtime refresh
│   │   │   ├── place.ts         whole-file lease placement
│   │   │   └── vacate.ts        token-qualified file removal
│   │   ├── file.ts              durable lease authority, incumbent observation and heartbeat
│   │   ├── holding.ts           the creating copy's holding scope and synchronous users
│   │   ├── loss-listeners.ts    holding loss notification capability
│   │   ├── machine/
│   │   │   ├── machine.ts       holding lifecycle routing
│   │   │   ├── placing.ts       settle placement without preempting the hard link on release
│   │   │   └── selectors.ts     holding readiness, placement outcome and retainability
│   │   ├── protocol.ts          typed holding logic inputs, outputs and placement outcomes
│   │   └── registry.ts          the process-native lease@1 registry
│   ├── publication.ts           report publication and epilogue markers
│   ├── reads.ts                 authoritative record reads and bounded open
│   ├── record-errors.ts         record damage and missing seal failures
│   └── writes.ts                single-file writes that first apply a committed pair
├── seal/                        Containment: the Review aggregate root
│   ├── seal.ts                  entry: Review and session ports, door writers, openReview, read tools, capture
│   ├── record.ts*
│   ├── seal-id.ts*
│   ├── target.ts*
│   ├── region.ts*
│   ├── coverage.ts*
│   ├── door.ts*                 the door's writers, revision schemas, tagged refusals, and pure admit()
│   ├── door-steps.ts            the shared door read, admission, transition checkpoints, staging, and commit
│   ├── sessions.ts              Review and session port contracts, session notices, and openReview
│   ├── session-markers.ts       read the durable host marker and compare before Binding clears it
│   ├── session-routing.ts       session-to-seal lookup, attendance, and cleanup of process hints
│   ├── capture.ts
│   ├── capture-paths.ts         capture whole-file targets and their ordered regions
│   ├── version-patch.ts         diff captured bytes and modes in scoped scratch files
│   ├── ends.ts                  comparison and freshness exports
│   ├── resolved-ends.ts         resolved comparison values, labels, and fingerprint seeds
│   ├── target-resolution.ts     resolve a target against the repository's current refs
│   ├── freshness.ts             bounded observations of worktree, pinned commit, range, and pull request targets
│   ├── diff.ts
│   ├── raw-diff.ts              decode Git raw records and their ordered patch sections
│   ├── content.ts
│   ├── quote.ts                 match quoted lines and explain anchor refusal
│   ├── evidence.ts              reference validation, side fallback, and entry dependencies
│   ├── views.ts                 sealed tree listings, code search, and the view entry points
│   ├── page-budget.ts           UTF-8 byte and line accounting for displayed pages
│   ├── region-page.ts           load, number, and page the captured region bodies
│   ├── region-selection.ts      diff request, selected chunk, and first-body continuation
│   ├── file-page.ts             source labels and bounded pages of numbered sealed file lines
│   ├── history.ts               bounded Git log, blame, and show
│   ├── tools.ts
│   └── repo-path.ts*
├── feature/
│   ├── agents/
│   │   ├── agents.ts
│   │   ├── agent.ts*
│   │   ├── registration.ts
│   │   ├── permission-policy.ts
│   │   └── access.ts
│   ├── dispatch/
│   │   ├── dispatch.ts
│   │   ├── lifecycle.ts*
│   │   ├── run.ts*
│   │   ├── panel.ts*
│   │   ├── obligations.ts*
│   │   ├── seat.ts*
│   │   ├── events.ts
│   │   ├── reconciliation.ts
│   │   ├── session-evidence.ts
│   │   ├── post.ts
│   │   ├── launch.ts
│   │   ├── assignment.ts
│   │   ├── settlement.ts
│   │   ├── decision.ts
│   │   ├── protocol.ts
│   │   ├── machine/
│   │   │   ├── machine.ts
│   │   │   ├── outstanding.ts
│   │   │   └── selectors.ts
│   │   ├── wait.ts
│   │   └── wait-summary.ts
│   ├── ledger/
│   │   ├── ledger.ts
│   │   ├── entry.ts*
│   │   ├── decide.ts*
│   │   ├── show.ts*
│   │   ├── tools.ts
│   │   ├── add.ts
│   │   ├── verdict.ts
│   │   ├── list.ts
│   │   └── note.ts
│   ├── report/
│   │   ├── report.ts
│   │   ├── directive.ts*
│   │   ├── gates.ts*
│   │   ├── render.ts*
│   │   ├── coverage-render.ts*
│   │   ├── directive-markdown.ts*
│   │   ├── findings-render.ts*
│   │   ├── filing.ts
│   │   └── epilogue.ts
│   └── settings/
│       ├── settings.ts
│       ├── file.ts*
│       ├── configure-flow.ts*
│       ├── wizard-draft.ts*
│       ├── wizard-editors.ts*
│       ├── wizard-ports.ts*
│       ├── wizard-seats.ts*
│       ├── configure-client.ts*
│       ├── rpc.ts*
│       ├── store.ts
│       └── configure.ts
└── workflow/
    ├── review/
    │   ├── review.ts
    │   ├── window.ts*
    │   ├── custody.ts*
    │   ├── request.ts*
    │   ├── ship-link.ts*
    │   ├── actor.ts
    │   ├── machine/
    │   │   ├── selectors.ts     Review writer receipt, liveness, and committed-seal projections
    │   │   ├── closing.ts
    │   │   ├── context.ts
    │   │   ├── hold.ts
    │   │   ├── machine.ts
    │   │   ├── settings.ts
    │   │   ├── watch.ts
    │   │   ├── window.ts
    │   │   └── work.ts
    │   ├── logic.ts
    │   ├── bureau.ts
    │   ├── observer/
    │   │   ├── definition.ts
    │   │   ├── machine/
    │   │   │   ├── machine.ts
    │   │   │   └── following.ts
    │   │   └── reading.ts
    │   ├── binding.ts
    │   ├── binding/
    │   │   ├── machine/
    │   │   │   ├── selectors.ts Binding writer receipt and liveness projections
    │   │   │   ├── changing.ts
    │   │   │   ├── clearing.ts
    │   │   │   ├── machine.ts
    │   │   │   └── recovering.ts
    │   │   ├── intent.ts
    │   │   ├── summary.ts
    │   │   ├── cancellation-latches.ts
    │   │   ├── effect/
    │   │   │   ├── clear.ts
    │   │   │   ├── finish.ts
    │   │   │   ├── link.ts
    │   │   │   ├── mark.ts
    │   │   │   ├── open.ts
    │   │   │   ├── recover.ts
    │   │   │   ├── reserve.ts
    │   │   │   ├── retire.ts
    │   │   │   └── validate.ts
    │   │   ├── ports.ts
    │   │   └── protocol.ts
    │   ├── lifecycle.ts
    │   ├── interrupted.ts
    │   ├── tools.ts
    │   ├── command.ts
    │   ├── prefix.ts
    │   ├── desk.ts
    │   ├── protocol.ts
    │   ├── decision.ts
    │   ├── lifecycle/
    │   │   ├── capture.ts
    │   │   ├── evidence.ts
    │   │   ├── recheck.ts
    │   │   └── refresh.ts
    │   ├── capture-requests.ts
    │   ├── capture.ts
    │   ├── launches.ts
    │   ├── writer-office.ts
    │   ├── settings-line.ts
    │   ├── door-access.ts
    │   ├── door.ts
    │   ├── door-jobs.ts         activation-local, take-once door and capture jobs
    │   ├── cancellation-latches.ts activation-local Review cancellation latches
    │   ├── active-seal.ts
    │   ├── effect/
    │   │   ├── arming.ts
    │   │   ├── capture.ts
    │   │   ├── epilogue.ts
    │   │   ├── file.ts
    │   │   ├── fresh.ts
    │   │   ├── probe.ts
    │   │   ├── refresh.ts
    │   │   ├── restore.ts
    │   │   ├── settings.ts
    │   │   ├── transact.ts
    │   │   ├── wake.ts
    │   │   └── foreign-recovery-lifetime.ts
    │   ├── inner-door.ts
    │   ├── observation.ts
    │   ├── reconciliation.ts
    │   ├── session-ports.ts
    │   ├── filing-channels.ts
    │   └── foreign-recovery.ts
    └── ship/
        ├── ship.ts
        ├── state.ts*
        ├── run.ts*              BootIdSchema and the identity of a Ship run
        ├── write-number.ts*     WriteNumberSchema: successful writes ordered by the Desk
        ├── step.ts*
        ├── handoff.ts*
        ├── job.ts               Ship job, trigger and verdict vocabulary
        ├── decision.ts          Ship invoke decision and mode vocabulary
        ├── protocol.ts
        ├── effect/
        │   ├── load.ts
        │   ├── drop.ts
        │   ├── attribution.ts
        │   ├── inquire.ts
        │   ├── read-proof.ts
        │   ├── recovery.ts
        │   ├── attached.ts
        │   ├── blocked.ts
        │   ├── checkpointed.ts
        │   ├── classified.ts
        │   ├── committed.ts
        │   ├── confirmed.ts
        │   ├── decided.ts
        │   ├── identity.ts
        │   ├── linked.ts
        │   ├── probed.ts
        │   ├── promoted.ts
        │   ├── render-committed.ts
        │   ├── repaired.ts
        │   ├── replanned.ts
        │   ├── stamp.ts
        │   └── submitted.ts
        ├── machine/
        │   ├── machine.ts
        │   ├── context.ts
        │   ├── progress.ts
        │   ├── watch.ts
        │   ├── assessing.ts
        │   ├── reconciling.ts
        │   ├── route.ts
        │   ├── job-routing.ts
        │   ├── command-routing.ts
        │   ├── recovery-routing.ts
        │   ├── render-routing.ts
        │   └── selectors.ts
        ├── logic.ts
        ├── outstanding-writes.ts
        ├── office.ts
        ├── office/
        │   ├── hooks.ts         Idle observation and model-request rendering
        │   ├── host-events.ts   Session-event admission and Ship share outcomes
        │   ├── recovery.ts      Boot pagination and non-replayed gap reconciliation
        │   └── writers.ts       Writer scope and direct delivery
        ├── evidence.ts
        ├── command.ts
        ├── storage.ts
        ├── desk.ts
        ├── host-evidence.ts
        ├── invocations.ts
        └── prompt.ts
```

`*` marks a **primitive module**. In each slice directory, the module named for the directory is its **entry**; every other unmarked module is **internal** to the slice. The layout manifests list all source modules and assign each slice its dependency band.

## Slice anatomy

A slice is a directory named for one bounded context. It has two public surfaces:

| Surface | File | Contains | Imports | Imported by |
| --- | --- | --- | --- | --- |
| **Primitives** | any `*`-marked module | Schema classes, literals, tagged unions, tagged errors, functions and methods over them, prompt copy, defaults | `effect`, `effect/*`, and other primitive modules | anyone: other slices, the seal record, the package entries, the GUI bundle |
| **Entry** | `<slice>/<slice>.ts` | named re-exports: its `Context.Service` and `Layer`, its registrations (`registerReport`, `reviewTools`, `ledgerTools`, `registerDispatch`, …), and the workflows other slices call | its own slice, primitives, and the entries of lower bands | slices in higher bands and `index.ts` |

The rules behind the table:

- **Primitives.** A primitive imports only `effect`, `effect/*`, and other primitive modules. One exception: `feature/settings/rpc.ts` also imports `@opencode/plugin/rpc`, because the settings RPC definition is built with `Rpc.define` and both apps supply that package. A primitive needs no `Layer`. It may read the clock (`budget` in `workflow/review/window.ts`, `budgetLine` in `feature/agents/agent.ts`), but it never yields a service someone must provide. That is why `platform/hash.ts`, which needs `Digest`, is not a primitive. Most primitives are pure; `feature/settings/configure-client.ts` is the exception. It imports only `effect` and settings primitives, so the GUI may load it, but it runs the configure flow at the host's Promise boundary (`Effect.runPromiseExit` in `configureFromHost`).
- **Entries.** An entry re-exports selected names: only those something outside the slice imports. `export *` and namespace re-exports are rejected. Slices do not share a uniform `register()`. Each exposes registrations named for what they register, with whatever parameters it needs (see [Ports point up](#ports-point-up)).
- **Internal modules** (`seal/capture.ts`, `feature/dispatch/events.ts`, `workflow/review/actor.ts`, …) are imported only from inside their own slice.
- **Host types** (`@opencode/*`) appear in entries and internal modules of several slices: `platform/`, `seal/sessions.ts`, the agents' and dispatch's hooks, the Review and Ship actors' effects. They never reach a primitive.
- **Machines** (`xstate`, `@xstate/effect`) appear only in internal modules: the four live actors, the Pump machine fronting each of Review, Binding, and Ship, the activation machine, the lease holding machine, and the review observer machine (`platform/station.ts`, `platform/mailroom.ts`, `records/lease.ts`, `workflow/review/{actor,logic,bureau,binding}.ts`, `workflow/ship/{actor,logic,office}.ts`) and dispatch's pure settlement machine (`feature/dispatch/settlement.ts`), rebuilt from the stored run for each step and never kept alive. A primitive never imports either; the import rule above already rejects it, and the GUI bundle check proves it for the built `dist/gui-experimental.cjs`.
- **Tests** sit outside the bands. They may import any module directly, including a slice's internal modules.

## Dependency bands

```mermaid
flowchart TB
    root["index.ts<br/>composition root"]
    pkg["tui.ts · gui.ts · rpc.ts<br/>package entries"]

    subgraph workflow["workflow/"]
        ship["ship<br/>Ship actor · its own aggregate"]
        review["review<br/>window · custody · refresh<br/>Review and Binding actors · Sessions"]
    end

    subgraph feature["feature/ (siblings: no imports between them)"]
        agents["agents<br/>knowledge level · access"]
        dispatch["dispatch<br/>runs · seats · wait"]
        ledger["ledger<br/>Dossier"]
        report["report<br/>gates · Directive · epilogue"]
        settings["settings<br/>directorate.json · RPC"]
    end

    seal["seal<br/>Containment · Review aggregate root · the door's steps"]

    subgraph seams["Seams"]
        records["records<br/>repository · lease · retention · export"]
        platform["platform<br/>Git · Host · Claims · Mailroom · Station · tool adapter"]
    end

    prims[("Primitive modules<br/>effect-only · no Layer · no xstate")]

    root --> workflow & feature
    pkg -. "settings primitives only" .-> prims
    ship --> review
    workflow --> feature
    workflow & feature --> seal
    seal --> records
    records --> platform
    workflow & feature & seal & seams --> prims

    classDef rootC fill:#f1f5f9,stroke:#475569,stroke-width:2px,color:#0f172a
    classDef flowC fill:#dcfce7,stroke:#16a34a,stroke-width:2px,color:#14532d
    classDef featC fill:#ede9fe,stroke:#7c3aed,stroke-width:2px,color:#4c1d95
    classDef aggC fill:#dbeafe,stroke:#2563eb,stroke-width:3px,color:#1e3a8a
    classDef seamC fill:#fef3c7,stroke:#d97706,stroke-width:2px,color:#78350f
    classDef primC fill:#e0f2fe,stroke:#0284c7,stroke-width:2px,stroke-dasharray:4 3,color:#0c4a6e

    class root,pkg rootC
    class review,ship flowC
    class agents,dispatch,ledger,report,settings featC
    class seal aggC
    class platform,records seamC
    class prims primC
```

The bands, lowest first: `platform`, `records`, `seal`, the five features (one band), `workflow/review`, `workflow/ship`. Each slice declares its band and modules in its manifest under [`layout/`](layout/).

Rules:

- **Imports point down.** An entry or internal module may import its own slice, any primitive, and the entry of any slice in a lower band. A primitive imports only primitives, in any slice.
- **Features are siblings.** A feature never imports another feature's entry. Features share through primitives and the seal aggregate; only workflows compose features. `workflow/ship` is one band above `workflow/review` and imports its entry.
- **Actors follow the bands.** An actor lives in the slice that owns its aggregate, and its effects reach other slices only through lower entries and ports. The Station sits in `platform/`, the lowest band, so everything it does through the slices above it is one port, `StationDuties`. The Review actor lives in `workflow/review` and implements `seal/`'s `Sessions` port.
- **No value-import cycles.** `seal/record.ts` imports the field-group modules of its owners (`workflow/review/window.ts`, `feature/dispatch/lifecycle.ts`, …), so those modules take `Seal` by `import type` only. Type-only cycles are fine because they are erased. The modules that need `Seal` as a value (`records/repository.ts` for `SealJson`, `seal/door.ts` for the door's revision schemas, `feature/report/filing.ts`, `feature/report/render.ts`, `workflow/review/lifecycle.ts`, `workflow/ship/step.ts`) import it and are imported by nothing `seal/record.ts` needs. A class used before its module initializes breaks plugin load.
- **Package entries stay at `src/`.** `index.ts`, `tui.ts`, `gui.ts`, and `rpc.ts` are the only root modules besides `exclusions.ts`. `index.ts` imports only slice entries and primitives. `tui.ts` and `gui.ts` import only primitives and `rpc.ts`. `rpc.ts` imports only primitives.

### Ports point up

When a lower slice needs something from a higher one, or a feature needs something from a sibling, the lower side declares what it needs and a higher layer supplies it. A capability with no registration state is a `Context.Service` provided in a `Layer`. A callback into closure state built at registration is a registration parameter. These are all the wires `index.ts` makes:

| What | Declared by | Supplied by | How |
| --- | --- | --- | --- |
| `Sessions`: session ↔ seal routing (the process-wide `Claims` hints; `active` for tools and the tap, `hinted` for hooks, bounded and never scanning the store) and markers, the door (`mutate`, and `post` for a write a hook or the tap queues and does not own), `report` and `autoReport` (commands to the review's `filing` state), `reconcile`, lockless `read`, `observe`, launches in flight (`takeOrigin` among them), `close` | `seal/` | `workflow/review` (`armedBureauLayer`: one Review actor per seal behind the Mailroom) | service port |
| `ActiveSeal`: a session's active seal and directory; `quiesced`, a review held still for a copy; `claimed`, whether a review has a live writer | `records/` | `workflow/review` (`armedBureauLayer`: the bureau's own `activeSeal`) | service port |
| `StationDuties`: `acquire`, `lost`, and `holder` (the lease), `boot`, `gap`, `subscribe`, `hear`, `apply`, `missed` | `platform/` (`station.ts`) | `index.ts`, from `ServerLease` (`records`); for `boot`, `ReviewBureau.boot`, the Ship Office's `adopt`, Binding's `recover` (`reviewTools`), and `Records.gc`; for `gap`, `ReviewBureau.gap`, and on a resubscription the Ship Office's `gap` too; the host's event stream; for `hear`, the Ship Office's `sessionEvent`; for `apply`, `applySessionEvent` (`feature/dispatch`); for `missed`, the Ship Office's `reconcile` of the event's session (the ship loop's share) or `ReviewBureau.reconcile` of each review `sealsTouched` (`feature/dispatch`) finds the event's sessions working on, through `Sessions` (the review's share) | service port, provided to `Station.start` |
| `autoReport`: file a Directive without the Liaison (a review abandoned or replaced) | `reviewTools` (`workflow/review`, for Binding's `retirePrior`) | `registerReport().autoReport` (`feature/report`), which asks the review's `filing` state through `Sessions.autoReport` | registration parameter |
| `sealed`: hand each new seal to the ship loop, which may own it | `reviewTools` (`workflow/review`), called from Binding's `link` step | `registerShip().sealed` (`workflow/ship`) | registration parameter |

The bureau `index.ts` builds, `armedBureauLayer`, is armed as it is built, before any tool, hook, or the Station is registered: its load time is the build's (only reviews sealed before it may be woken), and the reviews' own unattended work runs from the start: the deadline filing, which each review files itself, and settling outstanding runs as a review comes up. `bureauLayer` builds one unarmed for a test driving the bureau as a library, which does neither until `ReviewBureau.arm` hands it a load time. The `Gate` every tool, command, and hook passes (`platform/tool.ts`, open by default) is provided by `Station.layer` in the same slice, not wired by `index.ts`. What earlier versions wired as parameters is now a state of a live machine: the filing epilogue and its recovered-review notice run in the Review actor's `closing`, the settings line is frozen in its `open.settings` region, each review and ship keeps its own watch, and the ship loop hears each session event through `StationDuties.hear`, ahead of the review's `apply`.

`index.ts` also owns the two host transforms every slice contributes to: the command transform (`/directorate-export`, `/directorate-review`, `/directorate-ship`) and the tool transform. The tool transform registers every slice's tools in one fixed order, which is part of the prompt prefix. It holds no tool bodies, hooks, or review policy.

Not every cross-slice call is a port. `workflow/ship` calls review's `shipStamp` and `interruptedReview` through review's entry, which is one band down.

## The slices

### `seal/`: Containment

The Review aggregate root: what is under review, frozen, and who has read which part of it.

- **Owns:** `Seal` (the composed record), the `Containment` field group, and the root invariants; `Target`, `FileEntry`, `Region`, `Anchor`, `Side`; coverage marks and `Disposition`; capture (target ends, diff, snapshot, regions, fingerprints, drift check, and `Changes`: what differs since a seal, from `changesSinceSeal` and `changedBetween`); sealed content (quote and evidence checks, installed dependencies, and `linesOf`, which every line split of a file reuses); paged views; `RepoPath`, `RepoScope`, `LineRef`; `SealIdSchema` (`seal-id.ts`), the branded id every stored seal reference uses; the door's primitives (`door.ts`: the writers, the revision schemas, the tagged refusals, and the pure `admit`); the `Sessions` port and the door's shared steps (`sessionsBase`: session bindings and markers, `attend`, `admitted`, `stage`, `commit`, `release`); `openReview`, which commits a new review's first seal and ledger as one pair (`Records.create`, then `Records.commit`) and removes its directory if the capture fails before that. `workflow/review` provides `Sessions` and `ActiveSeal`.
- **Tools:** `directorate_diff`, `directorate_read`, `directorate_ls`, `directorate_grep`, `directorate_history`, `directorate_coverage`.
- **Field groups:** Containment, Coverage marks. **Artifacts:** `diff*.patch`, `snapshot*/` (persisted by `records/`).

### `feature/agents/`: Agents (knowledge level)

What every agent of a kind _is_ and _may do_. Reference data; it stores nothing.

- **Owns:** `AgentIdSchema` (and `DispatchableIdSchema`, the agents the Liaison dispatches) and the `Agent` class, with instances `Liaison`, `Auditor`, `Seat`, `Compliance` and one registry (`agentOf`, with `agentNamed` and `dispatchableNamed` for host-supplied names, and `Agent.is` to test one name against one agent); `Actor`; each agent's per-phase orders and dispatch rights; the ticking budget footer (`budgetLine`) and the cache-stable prompt notice (`budgetNotice`) an agent reads (Window × Agent).
- **Hooks:** agent and skill registration from `agents/*.md` and `skills/` (`registerBundled`); `permission.evaluate` (only Directorate agents call review tools, only the Liaison dispatches, no new Auditors or Seats once the budget drains, no new dispatches once it locks); harness withholding and lockdown tool stripping in the session prefix (`withholdHarness`, `lockdown`).

```ts
export class Agent extends Schema.Class<
  Agent,
  { readonly brand: unique symbol }
>("directorate/Agent")({
  dispatches: Schema.Array(AgentIdSchema),
  id: AgentIdSchema,
  launchableIn: Schema.Array(PhaseSchema),
  orders: Schema.Record(PhaseSchema, Schema.String),
  title: Schema.String,
}) {
  mayLaunch(child: Agent, phase: Phase) {
    return (
      this.dispatches.includes(child.id) && child.launchableIn.includes(phase)
    );
  }

  orderFor(phase: Phase) {
    return this.orders[phase];
  }
}

export const Compliance = Agent.make({
  dispatches: [],
  id: "directorate_compliance",
  launchableIn: ["normal", "drain"],
  orders: {
    drain:
      "DRAIN: finish the entry in hand; decide the rest only where evidence is clear, then hand off",
    locked: "LOCKED: record proved verdicts and stop",
    normal: "verify",
  },
  title: "Compliance",
});
```

### `feature/dispatch/`: Dispatch (operational level)

Each Auditor, Seat, or Compliance run the Liaison sends out in _this_ review.

- **Owns:** the `Dispatch` entity (`launching → running → completed | failed`, and a completed run that works again is `running` again) and its transitions; seat assignments (`Seat`: model and variant), `ModelRef`, the default panel (`DEFAULT_PANEL`); follow-ups (a follow-up to a finished run is a new run; to a running one, it joins); failures and unanswered questions.
- **Agents:** a dispatch stores the id of the agent it runs (`DispatchableIdSchema`: Auditor, Seat, or Compliance). Where behavior depends on the agent (seat status, unanswered questions, display names), it asks that `Agent` (`Seat.is`, `Auditor.is`, `Compliance.is`).
- **Tools and hooks:** `directorate_wait`, which follows the review's committed snapshots through `Sessions.observe` until a run it waited on ends, the budget phase moves on, or the review is reported (the phase moves on the review's own clock; when the review's writer moves to another activation of the process, `observe` follows the committed store instead, reading it again on each change that writer announces on the `Claims` bulletin and at the next budget boundary, with no timer looking at the store, and never takes the writer back, so a handover alone never ends the wait); subagent `execute.before` (assigns the next open seat) and `execute.after`; the review's share of each session event, `applySessionEvent`, which the Station's tap calls after the ship loop heard the event and before it pulls the next. Each of their writes is posted on the review's Pump (`Sessions.post`, Mailroom `post`), so it belongs to the activation from then on, not to the hook or the tap, which waits for it at most the 10-second hook deadline (`hookWrite` and `answered` for the subagent hooks, `tapWrite` for the tap); it is never withdrawn at that deadline: a write still queued then (behind a long refresh or filing) commits in its turn, within the review's command deadline (120 seconds, its wait in the queue included). A hook's write that fails, or never runs, is logged and marks the review due to reconcile from the host's record (`Sessions.reconcile`, which never waits behind a command or for a review to come up). A tap write that fails while the tap still waits fails the review's share (`TapWriteFailed`), and the Station marks that review; one still queued at the deadline is on its way, the share is done, and if it fails later it marks its review itself; one that never reached its review (the activation closed or stood down first, or its writer stopped) owes its event again, which the next tap of the same Location applies before its next event and as it subscribes (its review marked owed a reconciliation meanwhile). A launch registered after its hook gave up is recorded as the child runs: no seat model, and the title the hook gave the input as it went, so the child still links to it (`session.created` is always handled before a child's terminal events; `SessionEventTypeSchema` names the events it reads); settling runs from the host's records (`settleChildren`), which the Review actor runs in `reconciling`.
- **Launches in flight:** which seal and Liaison session each subagent call was launched for, so a child that appears after its review was reported is stopped rather than adopted. The subagent return hook takes and removes the launch origin in one operation. The review owns the launches: each origin (call id and Liaison session) lives in its Review actor's context (`launches`), seeded on restore from the runs its seal still records as launching, and reached through the `Sessions` port (`launch`, `launchesBy`, `takeOrigin(call)`, `lingering`), which sends `LAUNCH` and `TAKE_ORIGIN` straight to the review's actor while it runs here (heard in every state; a take answers once per origin). `launch` also hints the call process-wide (`Claims.hintLaunch`, plain strings, a few thousand at most), and `takeOrigin` takes the origin from the review's actor where it runs here and otherwise only from that hint: it never brings a review up, claims one, or reads the store, so the subagent tool's after-hook returns within 10 seconds while another activation keeps the review's writer (`test/dispatch-origin.test.ts`), and the writer keeps the origin until the call's result moves the review here or it ends. A launch made in another server process leaves no hint here, and the oldest hint goes past 4096: its result is still recorded on the session's review, without the check that the call was launched for it, and still without bringing a review up, claiming one, or scanning the store (`test/dispatch-origin.test.ts`). `launchesBy(parent)` also sees reviews another activation of the process holds: for every review `Claims` lists as held elsewhere, the committed seal's runs still launching. Dispatch keeps no registry of its own.
- **Field group:** Dispatches (stored as `children`).

**Agents or dispatch?** If it is true of every Auditor, it belongs in `agents/`. If it is true of _this_ Auditor in _this_ review, it belongs in `dispatch/`. The `directorate_seat` agent is knowledge; a seat assignment (one model on one panel position) is operational.

### `feature/ledger/`: Dossier

Findings and their verification.

- **Owns:** the `Entry` entity and its branded id `EntryId` (`F` and its 1-based filing number, found in text by `entryIdsIn`); `Verdict`, `Note`, and `Carried` value objects; `Ledger`, the `ledger.json` root, and its codec `LedgerJson`; `Severity`, `KindSchema`, `Lens`, entry statuses; decision authority as a specification over `Agent` (only the Liaison and Compliance decide; the Liaison decides open minor entries other sessions raised, never affirming the Liaison's own; no session confirms or resolves its own entry; only carried findings resolve, and only Compliance decides a carried verified finding); `reopen` on refresh, carrying entries into a re-check, and reopening duplicates of a refuted or resolved entry.
- **Shape:** every status carries the same fields, so `Entry` is one branded class with a `status` field rather than a union. Changes are named transitions (`Ledger.filed`, `Ledger.noted`, `Ledger.withEntries`, `Entry.decided`, `Entry.carriedAs`, `decide`, `reopen`) that rebuild through the constructors. An entry's `lens` is a `Lens`; actors' agent names stay strings, because any agent's tool call has an `Actor`.
- **Tools:** `directorate_ledger_add`, `directorate_ledger_verdict`, `directorate_ledger_list`, `directorate_note`.

### `feature/report/`: the Directive

The protocol gates and the Directive they let through.

- **Owns:** `Gates`, `Directive`, and the `Protocol` field group; the Directive's status and reasons (`assess`); the five protocol gates as specifications (Coverage, Seats, Active Personnel, Containment Drift, Unverified Dossier); rendering and filing (`finalize`), as the door transitions the Review actor's `filing` state runs (`issueDirective` for the Liaison, `fileUnattended` for an abandoned or expired review); `directorate_report` and `autoReport`, each a command to that state through `Sessions` (`ProtocolHold`, the gate's push-back, is a door primitive in `seal/door.ts`); the filing's `epilogue` (the review's sessions close, then the owner hears of an unattended filing or the caller of a recovered review hears the Liaison filed it, each notice under one host message id, so running it again tells no one twice), which the Review actor runs in `closing` once the filing is committed and its caller answered; the `report.md` artifact.
- **Tools:** `directorate_report`.
- **Field group:** Protocol & Directive.

### `feature/settings/`: Settings and Configure

`directorate.json` and the dialogs that edit it.

- **Owns:** the settings file schema (`SettingsSchema`, `SettingsJson`), scope (global or project), merge and precedence, the describe line; the configure dialog flow and its host adapter (GUI-safe primitives); the settings RPC definition (`DirectorateRpc`); `SettingsStore`, whose saves to one file take turns on a permit per canonical path that every activation in the process shares (`processLock`: two Locations, or a reload's old and new activations, save in turn) and refuse a save based on an older read of the file, with no lock directory. The settings RPC passes the activation's `Gate` like every tool and command: a server on standby, or an activation closing, refuses both its read and its write in the RPC's rejection, naming the server that holds the lease.
- **Tools and hooks:** `directorate_configure`; the settings RPC handlers (`configureRpc`). `/directorate-configure` runs in `tui.ts` and `gui.ts`. The Liaison's `[directorate settings]` line is review's: it is loaded once per open review and frozen in the Review actor's `open.settings` region, so mid-review edits never change the prompt prefix. Settings exports the line's text, `describe`.
- **Resolves, never defines, defaults:** a request, then the project file, then the global file, then the owner's default (minutes from `review`, seats from `dispatch`, scope and mode from `review`).

### `workflow/review/`: the review lifecycle

Opening, timing, holding, refreshing, and closing a review, and the actors that do it.

- **Owns:** `Window` and `Phase` (the budget clock: normal, then drain in the last 20% or 6 minutes if longer but never more than half, then locked at the deadline; per-mode minutes; the 1.5× panel factor; the takeover restart at half the budget, at least 5 minutes; a re-check's default of half its mode's minutes, at least 10; each phase's header and its name in refusals); `Custody` and its `Recovery` wake; `ReviewRequest`, `Mode`, `ReviewScope`, and the scope → target-kind table; create, refresh, and re-check (`sealing` and `rechecking` describe a new review's capture without committing it, which its own actor then does; `refreshed`, built on `refreshSeal`, is the transition the review's own `refreshing` state runs for `directorate_refresh`); resume, takeover, and abandon; the Ship link stamp (`shipStamp`) and `ShipIdSchema` (`ship-link.ts`), the ship's branded UUID; the Review actor, the Binding actor, and the bureau that fronts them (`armedBureauLayer`: the live `Sessions`, `ActiveSeal`, and `ReviewBureau`).
- **Tools, commands, and hooks:** `directorate_seal`, `directorate_refresh`, `/directorate-review`; the session prefix hook (`sessionPrefix`).
- **Field groups:** Window, Custody, and the Ship link on the ship's behalf (see [`workflow/ship/`](#workflowship-the-ship-loop)).

The budget belongs to the review, not to agents: its length varies per review (mode, panel, settings, takeover). What varies per agent is how it behaves in each phase, and that lives on `Agent`.

**The Review actor** (`actor.ts`, its effects in `logic.ts`) is one live `EffectActor` per seal, claimed process-wide as `review:<sealId>`, and the only writer of its seal and ledger. It starts from one consistent read (`Records.open`: the seal, the ledger, and the store version they came from), or, for a new review, already capturing: `ReviewBureau.capture(id, attempt)` leaves the capture in the bureau's job table under a request id of its own and brings the actor up with it, rather than asking it through the Mailroom. `capturing` runs the attempt, then commits the first seal and ledger as one pair (`openReview`) before the review opens; a capture that fails or is cancelled before its commit leaves nothing (its directory goes) and the actor ends `discarded`, and one stopped with its actor (a reload, a handover) ends at once and its caller hears `WriterStopped`. A stored review is restored to `open` or, once reported, to `closing`. `open` runs parallel regions:

- `work` serves the door's pure mutations one at a time (`idle` ⇄ `transacting`: ledger, diff, coverage, note, dispatch updates, takeover, ship link, export copy), and runs every stateful workflow in a busy state of its own with a registered effect: `filing` files the Directive (`REPORT` from `directorate_report`, `AUTO_REPORT` from Binding's `retirePrior`, or its own deadline filing past the deadline and its grace period: the gates, the freshness probe bounded at 20 seconds, drift, the dossier; a gate that holds commits the gaps it remembered and answers `ProtocolHold`; a pass publishes `report.md` with the reported seal and answers in one uninterruptible region, then the review closes); `refreshing` re-pins a moved target (`REFRESH` from `directorate_refresh`: capture with its three attempts against drift, carried marks, cleared drift, reopened entries; cancelled by its caller only before the commit); `freshening` and `restoring` adopt an out-of-band change to the store; `reconciling` settles runs from the host's records; and `probing` then `waking` wake a stalled Liaison (each host read in them gives up after 10 seconds, and the Liaison is then not woken this time; the wake itself halts a review its Liaison was interrupted in, on the history it reads inside its one uninterruptible region, rather than `probing` reading that history twice). The request in hand (the call, the prose) is Schema data in context; each command's reply travels on a reply Channel of the bureau. `idle` picks what is due, in that order.
- `window` keeps the budget's clock: `classify`, then a timer on the Effect `Clock` for each boundary (`normal → drain → locked → overdue`), re-armed when a commit moves the deadline (`WINDOW_CHANGED`) or the wall clock passed a boundary no timer fired for (`CLOCK_SYNC`: timers run on a monotonic clock that stands still while the machine sleeps, and every watch tick's `freshening` compares the phase at the wall clock's now with the phase the timers assume). `overdue` marks the deadline filing due, and marks it due again every 30 seconds until the seal is reported, so a filing that failed or declined (its own clock read before the grace ended) is tried again. Every snapshot change wakes whoever observes the review, so `directorate_wait` hears a phase change the moment the timer fires.
- `watch` re-arms every 30 seconds and marks what is due: a look at the store, runs to settle, and a probe for a stalled Liaison of a review sealed before this activation loaded.
- `hold` follows the seal's `halted`: a halted review is not woken until a resume or takeover clears it.
- `settings` freezes the Liaison's settings line (`unloaded → loading → frozen`): the first load that succeeds is kept, even when it is no line, and concurrent requests share that one load; a failed load answers its requests with what failed and is tried again on the next. `ReviewBureau.settingsLine(sealId)` sends `GET_SETTINGS_LINE` straight to the live actor, never queued behind `work` (the session prefix hook may fire from inside a wake the review itself is sending), and waits at most the hook's 10-second deadline. Without an answer (no actor runs the review here, or it did not serve the line in time), the prefix hook reads the settings unfrozen. `capturing` and `closing` answer that they do not serve the line, and entering `closing` answers anyone still waiting, so the line goes when `open` exits.

A filing, by the Liaison or unattended, leaves `open` for `closing`: `finishing` runs the epilogue (owed from the moment the filing is published: `Records.publish` writes `epilogue.owed` beside the review before its report, the epilogue removes it, and the Station's boot brings up every home review that still owes one, so a stop between the two is finished at the next boot), then `idle` serves read-only views, the saved Directive (`REPORT` runs `closing.filing`, which writes nothing; `AUTO_REPORT` leaves the seal alone; `REFRESH` is refused in `closing.refreshing`), and the ship link until it lingers out (60 seconds, or 10 minutes while subagent calls it made are open) and ends `sealed`. `YIELD` ends it `yielded` in any state (a handover), and `RECONCILE`, `LAUNCH`, `TAKE_ORIGIN`, and `cancel` are heard in every state.

**The Binding actor** (`binding.ts`) is one short-lived actor per session, claimed as `binding:<sessionId>`, that takes a review on for `directorate_seal`: started fresh, re-checked, resumed, taken over, or restarted by abandoning, one change at a time per session. `changing` runs its steps in order: `validate` (nothing written), `reserve` (the new id, and for a change that touches two reviews, a pending-binding intent under `<StateRoot>/.bindings/`, written before either record changes), `openOrTake` (the new review is captured and committed by its own Review actor through `ReviewBureau.capture`, or the named one taken over through the door; a failure there removes the intent only when the store shows nothing committed: one that came after the commit, or left it uncertain, goes on with the change), `retirePrior` (the replaced review is filed as abandoned, strictly after the new one committed), `mark` (the session's seal hint and `directorate-seal` marker), `link` (a new seal goes to the ship loop), and `finish` (the intent goes, and the caller hears the summary; a marker the host refused or did not take within 10 seconds keeps the intent instead, or leaves a `repair` intent for a change that had none, its ship link marked done, so the session's next Binding writes the marker again: a failed marker never unpublishes the committed seal). It starts in `recovering`, which repairs what an intent left: an uncommitted new review is cleaned away and never captured again, a committed one resumes at `retirePrior`, and custody that moved on meanwhile is a `conflict` that keeps the intent. With no intent, it rebuilds the session's seal hint from its marker and the open review it names (reads only: nothing is claimed, and every host read is bounded), drops a hint that names a reported review, and queues a marker still naming one for `clearing`, so a clear a close cut off heals itself. Every intent records the Location whose activation wrote it, and boot repairs only its own Location's (an intent written before intents named theirs: when a review it names is home by the bureau's rule), so another Location's crash is left for that Location. A cancel of the START it serves (its caller interrupted, or its ask timed out), heard at its root in every state, trips that START's latch: `validate`, `reserve` (its intent removed again), and `openOrTake` stop before the new review commits (the capture is cancelled through its own latch, never inside its commit), and the caller hears nothing further; once the new review has committed, the change finishes. It is the only writer of its session's `directorate-seal` marker and of the session's seal hint in `Claims` (which `Sessions.active` and its hook form `Sessions.hinted` consult before reading markers from the host, as they do a child's parent hint): `mark` hints and puts the new review on it (a takeover also tells the previous owner's Binding to clear that session's marker), and `CLEAR_MARKER_IF(sealId)`, which a review's epilogue or another session's takeover sends it, is heard in every state, waits in context while the Binding is busy, and is done in `clearing` (compare, then remove) once it is idle; a handover (`YIELD`) finishes the clears waiting before the actor ends. An idle Binding is released after its `idle` delay (30 seconds, on the Effect `Clock`).

### `workflow/ship/`: the ship loop

Review, fix, and re-check until the Directive is clean or the loop pauses.

- **Owns:** `ShipState`, with a stored `status` (`waiting`, `active`, `paused`, `complete`) and named transitions in `state.ts` that the Ship actor composes instead of choosing fields itself; the step it records as a typed union (`ReviewStep`, `FixStep`, `RecheckStep`, `FinishStep`, `ResumeStep`) stored as text, where unrecognized text fails to decode; one live Ship actor per ship session, claimed process-wide as `ship:<sessionID>`; the next-step policy and its decisions (`Proceed`, `Pause`, `Conclude`), read from the saved Directive and never from the model's reply; the 6-review and 30-round limits; the kickoff text.
- **Commands and hooks:** `/directorate-ship`; its own `context` and `experimental.idle` session hooks; its share of each session event, which the Station's tap hands it before the review's: done once the session's actor admitted the event into its inbox (which a ship being stopped hands to its next writer), and failed (`ShipEventUnheard`) when no actor took it within the hook deadline (10 seconds), so the Station marks that ship to reconcile from the host's record; adoption of this Location's running ships at boot; each running ship's own reconciliation from the host's record every 30 seconds (its `watch`), and at once after a gap in the host's events.
- **Storage:** `ship:<sessionID>` in OpenCode plugin storage, and `ship-attach:<sessionID>` beside it while an attach is in flight. Ship is its own aggregate.

The Ship Office (`office.ts`) fronts one `EffectActor` per ship session (`actor.ts`). Commands and new seals ask it through the activation's Mailroom, FIFO, within a tool's deadline; host events, the idle hook, and renders go straight to the live actor through the Mailroom's `direct`, never behind a job in flight (an actor not served here is brought up first), and wait at most the hook deadline; the Station's mark to reconcile goes the same way, and when no actor is served here it marks the ship owed (its next writer in the process reconciles as it comes up) and tells it on the activation's own fiber (Mailroom `detach`), never waiting for a ship to come up; `status` reads the stored record (or, if storage does not answer in time, the live actor's committed ship) and never waits behind a job or claims. Another activation that needs the ship takes it over through `Claims`, rehydrating it from storage. **Nothing a busy ship hears is lost.** Every job-starting event (`COMMAND`, `SETTLED`, `TERMINAL`, `ENQUEUED`, `IDLE`, `MOVED`, `SEALED`, `DELETED`) is admitted in any state into the actor's `inbox`, which `resting` takes up in order: a sender that stops waiting (a hook's deadline) loses nothing, and no event depends on the Mailroom's three offers. Nor does a stop lose it: `YIELD` (a handover, an eviction, a drain), heard in every state, lets the job in hand finish and stops the ship at rest (its context's `yielding` flag), taking up nothing more, and as the actor stops, what its inbox still holds (host events and hooks, and the job in hand if it was still reading the stored ship and so wrote nothing) is left on the Claims owed table for the ship's next writer in the process, in any activation or module copy, which takes it up first; a job cut off past reading leaves that writer a reconciliation owed instead. Commands and new seals are not handed over: their callers hear the writer stopped, and ask again (`test/ship-yield.test.ts`, `test/ship-handover.test.ts`). The session's deletion goes first: a state that only reads gives way to it at once (`abandoning`, its caller told the ship is gone), and a write in flight (`committing`, `submitting`, `linking`) lands before the record is removed. The cancel latch stops only commands; an event's job runs whether or not its sender still waits. The actor's `live` state runs three regions. `progress` serves one job at a time: from `resting` (`absent`, `driving.waiting`, `driving.active.{executing, parkedForChildren, wokenByNotice}`, `paused.{clear, pending}`, `complete`) it reads the stored ship (`loading`), gathers the host's evidence in named states (`inquiring`, `classifying`, `checkpointing`, `reconciling`, `confirming`, `attributing`, `proving`, `blocking`, `deciding`, `attaching`, `repairing`), and adopts only what its effects (`logic.ts`) wrote (`committing`, `linking`, `submitting`, `dropping`); `restore` maps the stored ship back to its resting state after each job. `context` answers the model-request hook whenever it is asked (`idle → checking → replanning? → committingRender`), even while `progress` is submitting, so a host that assembles a request from inside an admission never waits on it. The `context` region writes nothing but the plan's render, onto whatever is stored for the same plan; any other finding (a pause for a marker without provenance or a superseded plan, an unqueue for a checkpoint that hides it, dropping a stale plan) is a render job left to `progress` in `rulings`, which writes it onto the ship as stored once it rests, if that ship still runs the plan, and then answers the render; while an admission is in flight it is dropped and the render answered at once. So no job's write overwrites, or is overwritten by, one of the render's. Every write of `ship:<sessionID>` and `ship-attach:<sessionID>`, a removal included, takes the session's write permit, which every activation in the process shares (`processLock`): a render's write in flight lands before a removal, and one that starts after finds no record and writes nothing. Each such step runs on the activation's own fiber (Mailroom `detach`) and is waited for at most 10 seconds: one OpenCode holds longer still runs to its end, keeping the permit so that no later write of the session lands before it, while its job fails (`StorageUnanswered`), adopts nothing, and leaves the next job to read the record again. Each step is tracked as the session's until it ends, and the ship's actor scope joins every step it started as it stops, so the Pump releases the ship's claim, and the activation its server lease, only once each has landed; the closer itself still stops waiting at 30 seconds (`test/ship-landed.test.ts`). An automatic admission, which writes nothing, runs on the activation's own fiber too and holds no claim. `watch` marks a running ship due for reconciliation (`due.reconcile`), and so does the Station's gap in the host's events, heard in every state and taken up as soon as the job in flight ends. A running ship of this location that a prior boot drove is due on restore, so it reconciles from the host's record at once and never resends; one whose admission the prior boot left uncertain waits for the watch instead, because confirming it is final (an input the history does not show pauses the ship for good) and the host may still deliver an input it held queued across the restart. A command whose caller cancelled stops at the latch before its own write, removal, or submission; a manual prompt stops waiting on the host once the activation starts to close, its outcome an input that may be queued, so a reload never waits on a wedged host. The pure policy those states compose (what a settled input, a reconciliation, or a submission means for the stored ship) is in `handoff.ts`. OpenCode's history settles what a missed callback left: a live terminal callback and a reconciliation both ask it whether the ship's input was promoted and how every turn since it ended, so a missed delivery, success, or failure is made up for the same way live and after a reload (a reconciliation leaves a turn that settled in the last 10 seconds to this instance's own callbacks), and a command first checks whether an input the ship still names as queued was delivered unseen. A submission writes its intent, sends, and writes what the send left in one uninterruptible effect ([Invariant W](#invariant-w-commit-then-adopt)): one whose intent is not known to be stored never sends and names no input; one that fails after the host accepted it keeps waiting on that input; a refusal is read from the send's typed failure: one OpenCode typed, or a prompt that was gone, never queued the input, while a wait the 20-second cap or a reload stopped (`AdmissionTimedOut`, `AdmissionAbandoned`), a defect, or an interruption pauses on an input that may be queued, which Ship never re-sends. What the host's records prove about the ship's inputs (Ship's mark, completion notices, provenance, compaction, and why recovery waits or stops) is pure and lives in `evidence.ts`; the command's parsing, its errors, and the status text in `command.ts`; reading and writing the stored record in `storage.ts`.

**The Ship link.** A seal's `ship` field names the ship that owns the review. Ship never writes the seal. When ship attaches a new seal (`attaching`), it records the attach first (`ship-attach:<sessionID>`, the seal's id), then calls review's `shipStamp` (`workflow/review/lifecycle.ts`, exported from the review entry) with its id, interruptibly and for at most 30 seconds, then adds the seal to its chain and removes the record in one write (`linking`). `shipStamp` performs the write through the door with the `ShipLink` writer and the `shipped` transition (`workflow/review/ship-link.ts`): a command to the review's actor. The stamp is idempotent: a seal that names no ship is stamped, and one that names a ship already keeps it; either way it answers with the ship the seal names, and the review's door orders the ask after every stamp asked before it. A stamp not known to have landed (the ask failed or timed out), or an attach a stop cut short (a restored ship that finds the record reconciles at once), is decided by the review (`repairing`): the seal the record names is the single candidate, and the repair asks the review again to stamp it for this ship, so a stamp still on its way lands first and is seen. A seal that names this ship joins the chain; one that names another ship, or is gone, pauses the ship with why. A review that does not answer is read from its record instead: a seal that names a ship decides it the same way, and one that names none yet leaves the attach pending (`attachPending`), nothing written, and the watch reconciles again until the review decides, so a late stamp can never strand the ship.

### `records/`: Records

Where review records live, how long they stay, and how they leave.

- **Owns:** the review-record repository `Records` (`seal.json`, `ledger.json`, `report.md`, patches, snapshots), typed with codecs from the owners' primitives; `StateRoot`; `ServerLease`, the single-server lease (a `server.lease` file in each covered root, placed whole by hard-linking a fully written temporary file, kept by a 15-second heartbeat, reclaimed at once when its holder's pid is gone on this host or after 90 seconds without a heartbeat, and released only after the last activation holding it has stopped its writers; the holding is a machine, `holdingMachine` (placing, then holding while each heartbeat finds the lease still its own, then releasing; or refused, failed, or lost), hosted in a scope of its own in the module copy that placed it and reached by every copy through thunks on `globalThis`, so it survives the activation and the copy that placed it while another still holds it; placing it, like `Records.open`'s consistent read, retries by schedule; a custom `DIRECTORATE_STATE_DIR` takes the default root's lease too, default root first); atomic writes, and the ledger-and-seal pair commit through `commit.json`; the live writer's reads and writes: `Records.open` (the seal, the ledger, and the store version they came from, in one consistent read), `Records.create` (a new review's directory, removed if nothing was committed in it), `Records.commit` (what a revision changed, by the door's rule, uninterruptibly and without a lock, since the review's one live writer serializes its commits; it returns the `StoreVersion` after the write, which the actor adopts), `Records.settle` (finishes a pair commit a stopped writer left; `ActiveSeal.quiesced` settles before it copies), `Records.publish` (a filing: the `epilogue.owed` note, then `report.md`, then the reported seal; `epilogueDone` and `owedEpilogues` clear and list the note, which is never exported), and `Records.version` (three stats, no read); no record write takes a lock file, and a `mutation.lock` an older version left in a review directory is ignored; 31-day retention, which takes no lock: it leaves alone a seal `ActiveSeal.claimed` says has a live writer (any activation in the process holds its `review:<sealId>` claim, its actor runs in this activation, or a session here is bound to it) and checks the ages of the canonical files and pair journal again before deleting a review; listing, with `Records.find` for a seal that may be missing or damaged (it reads as none) where `load` would fail; the unredacted export ZIP of the committed generations, copied while the review is held still (`ActiveSeal.quiesced`) and freed before transcripts are collected, its manifest, and transcript collection; the `ActiveSeal` port.
- **Tools and commands:** `directorate_export`, `directorate_export_list`, `/directorate-export`.

### `platform/`: seams, the OpenCode adapter, and the actor runtime

Process and host capabilities with no review policy, and the machinery every actor runs on.

- **Owns:** `Git` (and the command runner, with `Git.rootOption` telling a directory outside any repository from a failing git), `Worktree`, `Host`, `ProcessIdentity`, and `nodeLayer`; host-record readers (`activity`, `turns`, `locationKey`, `createdAt`); the keyed permits, each key dropped when its last holder or waiter leaves: `keyedLock`, one activation's (the Mailroom's hydration per claim key), and `processLock`, shared by every activation and module copy in the process through a table of strings, native Promises, and their resolve thunks on `globalThis` (each ship's writes, `SettingsStore`'s saves); the tool and hook adapter (`adapter`, `DefineTool`, the `ToolCatalog`, `actor`, which decodes a tool call's agent and session into an `Actor`) and mapping slice errors to the text the model sees; the `Gate` every tool, command, and hook passes; `recover` and `ignore`; UTF-8 and SHA-256 helpers; stored-schema helpers (`Time`, `Count`, `sortedFields`); the host's ids mirrored as primitives (`SessionIdSchema`, `MessageIdSchema`, `CallIdSchema` in `host-id.ts`), whose types are the host's `Session.ID`, `SessionMessage.ID`, and `Tool.CallID`, so host records flow in without conversion and every other string becomes one by decoding.
- **`Claims`** (`claims.ts`): the process-wide table on `globalThis` of who holds the one live writer of each `review:<sealId>`, `ship:<sessionId>`, and `binding:<sessionId>`, across every activation and module copy, with each activation's epoch (fenced as it closes, forgotten once it drained), each holder's `yield` thunk, the session hints every activation routes by (a session's seal, as its Binding marked it; a child's parent: a few thousand of each at most, the oldest going first, and a deleted session's parent dropped), the subagent calls in flight (a launch hint per call, so a hook finds the review a call was made for without bringing a review up), what a stopped writer left owed (an unapplied Ship inbox, encoded as text, and the keys whose next writer reconciles as it comes up: each entry is keyed by its aggregate, or by its call for a launch hint, and taken only by that aggregate's next writer as it comes up, or by that call's own hook; no activation enumerates them, so another Location never acts on one but by its own demand), and a change bulletin (`announce` and `subscribe` per claim key, listeners as plain thunks on their own `globalThis` table: a review's holder announces every commit, phase move, and start, each Pump announces its stop right after it releases its claim, and an observer in any activation hears it). It holds only strings, Maps and Sets of them, and thunks: another module revision's classes would fail its brand checks.
- **`Mailroom`** (`mailroom.ts`): one per activation. An Office per actor family keeps one Pump per aggregate key, and a Pump is itself a machine hosted by `createEffectActor` ([chart 33](src/statecharts/33-pump.mmd)): `claiming` the key (asking another holder to step down, each wait capped at 30 seconds), `hydrating` the actor with `createEffectActor` in a Scope of its own, `live` (serving one command at a time from its FIFO: freshness, admission with up to three offers, the answer raced against the actor stopping, then the wait for the actor to be idle again before the next), `yielding` (the actor hears its family's `yielding()` event and gets 10 seconds to finish what it queued), and `stopping` (its Scope closes, joining any commit, and only then the claim is released). A handover, an eviction, a drain, or a stand-down waits in the FIFO behind what came first, also while the Pump still claims or hydrates. Each queued command's body and its caller's Deferred wait on the Pump's desk, beside typed reply Channels (tables of `Deferred`s, because `sendAndAwait` only acknowledges a transition). `ask` fails at its Channel's deadline (120 s for tools, 10 s for hooks) with `AskTimedOut`, which says the command may still complete; after its answer the caller waits for the actor to be idle again within what is left of that deadline. `tell` and `observe` give up within a tool's deadline; `peek` takes a committed snapshot and never hydrates; `direct` sends an event straight to the actor the key's Pump serves here, never behind its FIFO, and never hydrates, claims, or queues (false when none is served here); `actor` hands out the key's actor only while it runs, never a stopped one; `post` queues a command on the key's Pump like `ask`, within the channel's deadline, but hands its outcome to the activation instead of its caller: it runs on the activation's root scope, which closes only after every Pump stopped and every posted command was heard (that wait capped at 30 seconds: one still unheard is interrupted as the root closes, and hears that), and the poster's `then` hears how it ended, once (its answer, its failure, or why it never ran), so a hook or the tap that stops waiting neither withdraws nor orphans it, and a close never drops it unheard (`test/mailroom.test.ts`). `detach` runs fire-and-forget work (a Binding's marker clear, a wake's synthetic send, a deposition, a ship's plugin-storage step or automatic admission, a reconcile told to an aggregate not running here) on a fiber of that same root scope, so nothing of it outlives the activation; the one fiber that does is the close's own drain (`Effect.forkDetach`, the only one in `src/`), which must outlive the closer's 30-second wait. A Pump's stop announces on the key's bulletin right after it releases the claim, for every family. A second small machine, the activation ([chart 34](src/statecharts/34-activation.mmd)): `open`, `standingDown` → `suspended`, and `fenced` → `drained`, is the one answer to whether the activation takes commands; the Station commands it, and `opened` resolves once it takes commands again (at once while `open`, or once a stand-down still draining ended and a resume opened it); the Station's boot waits on it at most 30 seconds. It counts dead letters. Its close is fenced and drained; the closer waits at most 30 seconds, but a writer still committing then keeps its claim until it stops, and `afterDrain`, the scope the server lease forks from, closes only once every writer has stopped.
- **`Station`** (`station.ts`): one per activation, the activation's own lifecycle, its context the activation, the Location, and the lease it holds. It takes the server lease before any writer runs (refused, it logs the holder and stands by, and the `Gate` refuses every tool and command with `ServerElsewhere` and leaves hooks inert), boots once the activation takes commands (a lease taken again while the last stand-down still drains waits for it, at most 30 seconds, as every waiter on a writer's stop does; `StationDuties.boot` fails if that wait runs out or the activation refused any adoption, and runs again every 15 seconds while it fails, tools refused meanwhile with `StationNotReady`; `test/station-tap.test.ts`), taps the host's session events one at a time, guards the lease (losing it, it deposes to `standby`), and drains on close or on the host's `location.shutdown`; each of those states commands the Mailroom's activation machine. The `Gate` waits for it at most 120 seconds for a tool and 10 for a hook. Its lease is given up only after the activation's writers have stopped.
- **Not the only place host types are read.** Other slices read host events and session records in their own entries and internal modules. What `platform/` guarantees is narrower: tool calls reach slices as an `Actor`, and host types never reach a primitive.

### `exclusions.ts`: withholding

A shared kernel: secret-like paths, dependency directories, and scope matching. Every slice that shows or captures files uses it; changing it changes all of them.

## Ownership

### One aggregate, one door

A review is one aggregate: the `Seal` root plus its `Ledger`, with one live writer, its Review actor. Every write to a review goes through `Sessions.mutate`, which the bureau (`workflow/review/bureau.ts`) turns into a command to that actor; the door's steps are `seal/`'s, in `sessionsBase`:

```ts
// workflow/review/bureau.ts (shape)
mutate(sealId, writer, transition) =>
  office.ask(doors, sealId, (requestId) => {
    jobs.set(requestId, job); // the door job waits on the desk, outside the machine's context
    return { requestId, type: "TRANSACT" }; // a pure mutation: open.work.idle (or closing.idle) → transacting, echoing `accepted`
  });

job = Effect.uninterruptibleMask((restore) => {
  // load, bind a participating ToolCall's session, admit (write, read, or skip), transition: cancellable
  const staged = raceFirst(restore(stage(sealId, writer, transition)), cancelled);
  if (isNone(staged)) return adopted(sealId, "cancelled");
  const seal = commit(sealId, staged); // Records.commit: only the parts the revision returns
  reply(caller, staged.revision.out); // the caller hears in the same region as the commit
  return adopted(sealId, outcome, seal); // onDone: the machine adopts the committed seal and store version
});

report(sealId, toolCall, prose); // REPORT → open.work.filing: the actor runs issueDirective itself, then publishes and answers
autoReport(sealId, reason, abandonedBy); // AUTO_REPORT → open.work.filing (fileUnattended)
refresh(sealId, toolCall); // ReviewBureau: REFRESH → open.work.refreshing (refreshed)
read(sealId, toolCall, body); // lockless: the live actor's committed seal, or the stored one; the same guards, no write
observe(sealId); // the committed seal and its phase, after every commit and phase move, until it is reported; it follows the writer across a handover or reload and never takes it
```

The Mailroom serves a seal's commands one at a time, in order. Before each, it compares the store version with the actor's and, if another process or a repair wrote the seal, has the actor adopt it first (`STORE_CHANGED` → `restoring`). A caller that stops waiting sends `cancel`: it trips the job's latch, which stops the job before its commit and never inside it, and the caller gets no answer.

**Writers.** The writer says who writes, and so which guards apply. The union is:

| Writer | Who | On an open seal | On a reported seal |
| --- | --- | --- | --- |
| `ToolCall` | a tool call by an `Actor` | guards below | refused (`SealReported`), or with `reported: "shown"`, run and nothing saved |
| `BackgroundWrite` | session events, subagent hooks, run reconciliation (`reconciling`), and filing without the Liaison (`AUTO_REPORT` and the deadline filing, in `filing`) | written | left alone silently |
| `RecoveryWake` | the Review actor's `waking`, waking a stalled Liaison (uninterruptible once loaded) | written | left alone silently |
| `ShipLink` | `shipStamp` stamping the ship's id | written | written |
| `Takeover` | `directorate_seal resume`, from Binding's `openOrTake`; binds the new owner only after the transition | written | run and nothing saved; the transition refuses it itself |

A `ToolCall` carries three options, each with a default. The door reads them through `ToolCall`'s getters `ownerOnly`, `catalogChecked`, and `showsReported`:

- `callers`: `"participants"` (default) or `"owner"`. An owner-only tool needs the session that sealed (`NotOwner`).
- `lockdown`: `"catalog"` (default) or `"exempt"`. Once the budget locks, a catalog-checked call runs only if the `ToolCatalog` says the caller's agent keeps the tool (`Lockdown`). The door checks this when the actor admits the command, because a model step that began before the deadline still offers tools the prefix strips at lockdown.
- `reported`: `"refused"` (default) or `"shown"`.

**Transitions.** A transition receives the review: the seal as loaded, its ledger (an Effect, loaded only if asked for), and `checkpoint`. It returns a `Revision`: `out` plus what it changed, either `RevisedSchema` (an optional `seal` and `ledger`) or, when the Directive is filed, `FiledSchema` (a `seal` plus a `report`). Only the parts returned are saved (`Records.commit`): the report with its reported seal, the seal and ledger together, or either alone. A transition that returns neither writes nothing. `checkpoint(next)` saves `next` before the transition goes on to cause an outside effect; the recovery wake uses it to save its intent before sending the wake. The door still saves the final result.

**The inner door.** The Review actor's own busy states `reconciling` and `waking` run existing workflows that write their seal through `Sessions.mutate`. Asking the actor would wait on itself, so these states run behind an inner door (`InnerDoor` in `workflow/review/logic.ts`, an ambient `Context.Reference`): `mutate` for that one seal stages and commits inline, and the state hands back the last seal committed for the machine to adopt. A recovery wake runs uninterruptibly once loaded.

**Who reaches the seal without the door.** `directorate_read`, `directorate_ls`, `directorate_grep`, `directorate_history`, and `directorate_ledger_list` resolve the seal with `Sessions.sealFor`, without the actor's queue or the door's guards, because they write nothing: it reads the live actor's committed seal when this activation holds the review and the store otherwise, and never claims or waits behind a command (`permission.evaluate` and the session prefix read `Sessions.active` the same way, and the frozen settings line is asked of the local actor directly). At lockdown they are withheld from callers by tool stripping in the session prefix, not refused by the door. `Sessions.read` (`directorate_wait`) applies the door's guards to the committed seal (the live actor's if this activation holds the review, the stored one otherwise) and never waits behind a command or claims the review.

**Field-group ownership.** Each field group is rebuilt only through its owner's transition functions, and those call `Seal`'s `with<Group>` methods. A caller's transition may _compose_ another owner's transition: dispatch's event handler calls review's `halted` when the user interrupts the Liaison; report's auto-report calls review's `abandoned`; refresh composes seal's `repinned` and `carryMarks`, report's `driftCleared`, and ledger's `reopen`. A caller never rebuilds another owner's group itself. `Seal.make` and `new Seal` appear only in `seal/record.ts`.

Nothing lints or tests ownership. It holds by convention and review.

### Invariant W: commit, then adopt

`@xstate/effect` runs each invoked effect in the actor's Scope. Closing that Scope (an eviction, a handover, a reload, a lost lease) interrupts the effect and waits for an uninterruptible one to finish, but delivers no `onDone`: the actor is already stopped (`test/xstate-effect-lifecycle.test.ts` pins this). A machine that waited for `onDone` to record a write would lose the record; one that recorded first would claim a write that never landed. So the effect owns the durable record and the machine only adopts it. Every effect that writes durable state:

1. writes inside one uninterruptible region, from its intent to its outcome (`Effect.uninterruptible` or `Effect.uninterruptibleMask`), so a stop finishes the write it started;
2. answers its caller from inside that region (a Channel's `reply`, the desk's `finish`), so the answer and the write agree;
3. hands back only what it committed (the committed seal and store version, or the ship write and its number), and the transition adopts that and nothing else;
4. bounds every host call inside the region (a recovery wake's admission and an automatic ship marker wait at most 20 seconds, the wake's reads of the Liaison's session and history at most 10, and each of a ship's plugin-storage steps at most 10, the step itself running on to its end in order, on the activation's own fiber, and joined by the ship's actor scope as it stops, so the ship's claim and the server lease wait for it to land), and waits on no other actor inside it (a ship's ask to the review to stamp a seal runs between the attach's intent and its outcome, interruptibly, for at most 30 seconds), so a wedged host or a busy review cannot hold up a reload; past the bound, the outcome it records is uncertain, and the next job reads it again;
5. lets only the part before its commit be cancelled: a `cancel` trips a latch the effect races before it commits, never during.

What follows from it:

- **No `createSnapshotCodec`.** Restoring a persisted snapshot restarts the invocations in flight from the beginning, which would send an uncertain prompt or wake a second time. `seal.json`, `ledger.json`, `commit.json`, `report.md`, and `ship:<sessionID>` stay the durable state, byte for byte as before, with `ship-attach:<sessionID>` beside the ship while an attach is in flight; a rehydrated actor rebuilds from them.
- **Never resend what may have been sent.** A recovery wake whose intent was saved and whose admission was not is uncertain and is never sent again; if the host's history shows it arrived, that is recorded. A ship input whose admission is uncertain stays named in `paused.pending` until it is delivered, cancelled, or forgotten. Progress then comes from an explicit `directorate_seal resume` or the deadline filing.
- **A rehydrated actor reconciles.** It cannot know what the host did while no writer listened, so it asks: a review brought up again (by the Station's boot, a gap, a demand handover, a reload, or a command) settles its outstanding runs from the host's records at once, as well as on its watch or a gap, and so does one the Claims owed table names (a write its previous writer queued never reached it, or a gap marked it while no writer here held it); a ship reconciles a prior boot's turn and asks the review to decide an attach left in flight. Two exceptions, each a real requirement: a review brought up only to serve a read (an observer that finds no writer anywhere) asks nothing of the host as it comes up, and the probe for a stalled Liaison always waits for the review's watch, because after a restart the host restores the executions it suspended and a probe at once would find a Liaison it is about to resume looking stalled. A wake whose admission is uncertain is never sent again either way. (An unarmed bureau, which a test drives as a library and settles itself, does no unattended work.)
- **A write is committed, or on its way and recoverable.** A hook's or the tap's write to a review is posted on the review's Pump and belongs to the activation; one that never reaches the review (or is interrupted unheard as its activation closes) leaves its event owed (the tap's, to the next tap of the same Location, which applies it again, with its review marked owed a reconciliation should that Location never come back; an owed event is kept 10 minutes at most, and 512 across the process) or the review marked to reconcile (a hook's). A ship's unapplied inbox goes to the ship's next writer. What cannot be put on its way fails its share, and `missed` marks the aggregate to reconcile from the host's record. These owed tables live in the server's memory: a server that exits with something owed leaves its successor only the host's records.
- **A stop finishes a commit, not a capture.** A door job whose actor closes under it runs to its end, so the Mailroom's close waits for it (the closer for at most 30 seconds, the job's claim and the server lease until it ends); a new review's capture is interruptible until its commit, so it stops at once and leaves nothing.

### One server, many activations

**The lease.** The Station's `leasing` takes `ServerLease` before any writer runs. Granted, the activation is `active`. Refused, it is on `standby`: hooks are inert, every tool and command fails with `ServerElsewhere`, naming the holder's pid (and host), and it tries again every 15 seconds, taking over once the holder exits. Activations in one process share one holding: a machine (`holdingMachine`, [chart 35](src/statecharts/35-lease-holding.mmd): `placing → holding`, then `beating` 15 seconds after each heartbeat (an `after` delay on the Effect Clock) and back to `holding` while the lease is still its own, then `releasing → released`, or `refused`, `failed`, `lost`) hosted in a scope of its own in the module copy that placed it, so it outlives that activation, and that copy, while another activation or copy still holds it; the file is vacated only by the process's last release, which marks the holding let go in the same synchronous step, so no copy retains it afterwards: one that found it just before waits for it to be released and places its own (`test/records-lease.test.ts`). A holder that finds at a heartbeat that its lease was taken or removed is `deposing`: the Mailroom's activation stands down at once (every actor hears it is being stopped and stops, a commit in flight finishing first, and releases its claim), the lease is given up once they all have, and the Station is on `standby` (fail-stop, as on a refusal: tools name the new holder, or say the lease was lost) until its next check 15 seconds later. The Station waits for the stand-down at most 30 seconds; a writer still committing past that keeps its claim, and the lease waits for it. **The lease outlives the writers.** Its scope forks from the Mailroom's `afterDrain`, not from the activation's scope, so it is released only once every writer of the activation has stopped: on deposition after the Mailroom stood down, on close after the drain, either one even past its 30-second cap. Closing runs in this order by construction: the tap stops, the epoch is fenced, the Mailroom drains, and the lease goes. A process that exits first leaves a lease whose pid is gone, reclaimed at once. Losing the lease to another process hands nothing over: the new holder starts from the stored records, and what the old one held only in memory (owed events, launch hints) is gone with it.

**Claims.** Inside the server, writers are arbitrated by `Claims`:

- **One writer per key.** `review:<sealId>`, `ship:<sessionId>`, and `binding:<sessionId>`. A claim is synchronous on the JS thread, so two activations never race for one.
- **Home adoption.** Boot and a gap in the host's events adopt only this Location's work: reviews sealed in its directory or of its repository (session hints are process-wide, so a hinted session says nothing about whose review it is); ships recorded at this Location; interrupted bindings whose intent names this Location (or, written before intents named one, names a home review). Boot also hints each open home review's Liaison and dispatched sessions to it again, a hint the process already holds left alone, so a hook finds their review after a restart without scanning the store. Another Location's review comes here only on this Location's own demand: a tool call, a hook, or an event of one of this Location's own sessions that works on it. Never through what another Location left: an event another Location's tap owes is applied again only by a tap of that Location (`test/owed-events.test.ts`), and an owed reconciliation, a ship's hand-over, or a launch hint is taken only by its aggregate's next writer, or its call's own hook.
- **Demand handover.** A command for a key another activation holds calls the holder's `yield` thunk: the holder's Pump queues the step-down behind what came before it (a hydration in flight, then its command in flight), tells the actor `YIELD` (it ends `yielded`), closes its Scope (joining any commit), and releases the claim. The asker's Pump then claims the key and rehydrates the actor from disk, trying three times at most (each wait for the holder capped at 30 seconds) before it fails with `ClaimContested`. The handover is the holder's: concurrent askers share it, an asker that is cancelled only stops waiting (and a Pump still claiming for no caller stops), and only the holder releases its claim, so a step-down that fails or hangs leaves the key held and the asker gives up (`ClaimContested` or `AskTimedOut`). A hydration goes live only if the claim is still its own and the activation still takes commands; otherwise it closes the actor's Scope and gives the claim back.
- **Epoch fencing.** Each activation's Mailroom has an epoch. Closing the activation (its Scope, or the host's `location.shutdown`) stops the Station's tap, fences the epoch (no new claim or command: `MailroomClosed`), and drains each Pump, also one still claiming or hydrating (its command in flight finishes, its actor hears it is being stopped and finishes what it queued, then it stops and releases its claim). The 30-second cap bounds how long the close waits, not who owns what: a writer still committing finishes in the background and keeps its claim until its actor has stopped, so a successor asking for it meanwhile waits for its step-down (within its own deadline) instead of hydrating a second writer. An overlapping reload's new activation claims what the old one gives up.
- **A previous boot, not another server.** One server writes the state root, so a seal or ship record naming another pid was written by an earlier boot of this server: it is adopted and reconciled like any other, and nothing whose admission is uncertain is sent again.
- **Reconcile on rehydrate.** See Invariant W. The Station's tap marks a gap each time it subscribes: a review running here hears `RECONCILE` at once, every other home review is marked owed (its next writer in the process reconciles as it comes up) and brought up on the activation's own fiber, and on a resubscription every running ship is marked the same way; the gap waits for no aggregate to come up and runs first, so it is never skipped (one that outlasts the deadline finishes on the Station's scope, behind the stream); the replay of the owed events after it gets what is left of one 30-second share deadline, and what it had no time for stays owed. A share of an event that fails or overruns marks exactly the aggregate it was for (see the tap, below).
- **Lockless reads.** A read never takes a writer from anyone. `sealFor` and `read` never claim: they take a held actor's committed snapshot, or the store. `observe` (`directorate_wait`) hosts an observer machine per observation ([chart 36](src/statecharts/36-review-observer.mmd): `opening`, `locating`, `following.local` or `following.remote`, `unheld`, `adopting`, `ended`) that follows the writer wherever it is, and brings the review up here only when no activation holds it (after a 1-second grace, an `after` delay on the Effect Clock, in which no handover announced itself), as a writer that asks nothing of the host as it comes up.

**The tap.** One subscription per activation, gated: the subscription opens first, the gap since the last one is marked, and then this Location's events a review never got are applied again, while new events wait, both within one 30-second share deadline, which the first event's own replay shares too, so no event waits for them longer (the gap goes first, so the replay can never starve it; an owed event the replay had no time for stays owed, for the next event's replay, and so does the one a stop interrupted it in; the window's end is `mark`'s output, kept in the Station's context until its first event used it; `test/owed-events.test.ts`), and then the next event is pulled from the host only once the one before was handled. Each event first hints a child's parent (`session.created`), then the ship loop hears it, then the review applies it, once per process (an event two activations hear is handled, both shares, by the first). A share is done once what the event carries is committed, or on its way and recoverable, and fails otherwise (`ShipEventUnheard`, `TapWriteFailed`): the ship loop's once the session's actor admitted the event into its inbox (a ship being stopped hands what its inbox holds to the ship's next writer in the process), the review's once its write committed or is still queued at the hook deadline on the review's Pump (Mailroom `post`: owned by the activation, never by the tap; a write that never reaches the review owes its event again, on a process-wide table, recorded with the Location whose tap heard it, that the next tap of that Location applies before its next event and as it subscribes, because the host's record does not show everything an event carried, such as a follow-up's inbox evidence). Each share is bounded at 30 seconds: one that fails or overruns is cancelled, and `StationDuties.missed(share, event)`, which runs beside the tap, marks exactly that share's aggregates to reconcile from the host's record (the ship of the event's session, or each review the event's sessions work on), so one busy aggregate never stalls the others and an event is reconciled rather than lost. Of two activations tapping one Location (an overlapping reload), only the one that subscribed last handles its events, so the old one never takes a writer back from the new one. A stream that ends or fails is subscribed again after 5 seconds; there is no replay cursor, so the gap mark above makes up for what it missed.

**The ask DAG.** A command waits for another actor only along these edges, so no two Pumps ever wait on each other:

```text
tool or command ──▶ Binding ──▶ Review
                       └──────▶ Ship ──▶ Review
Station tap ──▶ Ship's inbox (never behind a job; waits ≤ 10 s) ──▶ Review
Station tap ──▶ applySessionEvent ──▶ Review (posted on its Pump; waits ≤ 10 s)
subagent hooks ──▶ Review (posted on its Pump; waits ≤ 10 s; the origin lookup never brings a review up)
idle hook ──▶ Ship's inbox (never behind a job; waits ≤ 10 s)
render hook ──▶ Ship's context region (never behind a job)
```

Review never asks Ship or Binding. Its epilogue closes the review's sessions through `Sessions`, and `Sessions.close` tells the owner's Binding `CLEAR_MARKER_IF` without waiting for it (a tell on the activation's own fiber, Mailroom `detach`), because that Binding may itself be waiting on this review to retire it. Each session's `directorate-seal` marker has one writer in the process, the session's Binding (`binding:<sessionId>` is claimed process-wide), so an old review's epilogue in one activation can never erase the marker a newer review's Binding wrote in another. The interruptions a filing causes reach the review in `closing`, which serves nothing but read-only views and the ship link.

### The composed record

`seal/record.ts` spreads each owner's stored field group, so `seal.json` stays flat. Each group has one rebuild method on `Seal`. The owner's transitions take the seal by `import type` and return `seal.with<Group>(…)`, so no field-group module needs a value import of `seal/record.ts`:

```ts
export class Seal extends Schema.Class<Seal, { readonly brand: unique symbol }>(
  "directorate/Seal"
)(
  // Keys stay in alphabetical order across the field groups: seal.json is encoded in field order.
  Schema.Struct(
    sortedFields({
      ...Containment.fields, // seal
      ...StoredWindow.fields, // workflow/review
      ...Custody.fields, // workflow/review
      ...Protocol.fields, // feature/report
      children: list(Dispatch), // feature/dispatch
      ship: opt(ShipIdSchema), // the Ship link
    })
    // Spreading StoredWindow's fields drops its check; the root re-applies it.
  ).check(windowCheck)
) {
  static open(pins, window, custody) {} // a new review at generation 0, before capture: Containment's Pins, nothing Captured
  get pinsCommit() {} // its post-image is a commit, not the working tree
  get window() {} // the Window value object
  withContainment(containment) {} // seal: capture, re-pin, coverage marks
  withWindow(window) {} // workflow/review
  withCustody(custody) {} // workflow/review
  withProtocol(protocol) {} // feature/report
  withDispatches(children) {} // feature/dispatch
  withShip(ship) {} // stamped by workflow/review
}
```

### Field groups

| Field group | Owner | Fields | Changed only by |
| --- | --- | --- | --- |
| Containment | `seal` | `id` `repo` `target` `baseSha` `baseTip` `headSha` `postImage` `fingerprint` `sigs` `files` `deleted` `regions` (geometry) `gen` `refreshes` `description` `mode` `lensesOff` `panel` `question` `recheckOf` | `Seal.open` (`seal/record.ts`); `capture` and `repinned` (`seal/capture.ts`); called by review's `sealing`, `refreshSeal`, and `rechecking` |
| Coverage marks | `seal` | `regions[].readBy` `ownerRead` `offsets` `disposition` `note` | `markShown`, `dispose`, `carryMarks` (`seal/coverage.ts`); `carryMarks` on refresh and re-check |
| Window | `workflow/review` | `createdAt` `deadline` `budgetMinutes` | `Seal.open` with `Window.open` at sealing; `restarted` (`workflow/review/window.ts`) with `Window.takeover` or a named budget on resume |
| Custody | `workflow/review` | `owner` `ownerSession` `previousOwnerSessions` `resumedAt` `halted` `abandoned` `host` `pid` `recovery` | `started` (through `Seal.open`), `resumedBy`, `halted`, `abandoned`, `waking`, `woken` (`workflow/review/custody.ts`) |
| Dispatches | `feature/dispatch` | `children` | `launched`, `claimed`, `enqueued`, `inboxSettled`, `finished`, `resumed`, `returned`, and `reconciled` (`feature/dispatch/settlement.ts`): each rebuilds one settlement machine from the stored run and applies one pure step; `reconciled` settles runs from host records after a reload. `feature/dispatch/lifecycle.ts` keeps the `Dispatch` record, its predicates, and its builders |
| Protocol & Directive | `feature/report` | `gates` `directive` `reportedAt` `autoReported` `freshnessUnverified` `staleFiles` | `pushedBack`, `freshnessChecked`, `directiveFiled`, `driftCleared` (`feature/report/directive.ts`); refresh composes `driftCleared` |
| Ship link | `workflow/review`, for `workflow/ship` | `ship` | `shipped` (`workflow/review/ship-link.ts`), from `shipStamp` (`ShipLink` writer), with the id the ship hands it |

### Artifacts

| Artifact | Schema owner | Persisted by |
| --- | --- | --- |
| `seal.json` | `seal` | `records`, by the review's actor |
| `ledger.json` | `feature/ledger` | `records`, by the review's actor |
| `diff.patch`, `diff.g<N>.patch`, `snapshot/`, `snapshot.g<N>/` | `seal` | `records` |
| `report.md` | `feature/report` | `records`, once |
| `epilogue.owed`: an empty note that a filing's epilogue is still owed, written before `report.md` and removed by the epilogue; boot finishes the epilogue of every home review that still has one; never exported | `records` | `records` (`Records.publish`, `epilogueDone`), by the review's actor |
| `commit.json`: a ledger and seal pair until both files are replaced; reads prefer it, the review's next write finishes it | `records` | `records`, by the review's actor |
| directory layout, 31-day retention | `records` | `records` |
| `server.lease`, in the state root and, under a custom `DIRECTORATE_STATE_DIR`, the default root | `records` | `records` (`ServerLease`), heartbeat every 15 seconds |
| `.bindings/<session>.json`: a pending-binding intent, while a replacement or takeover touches two reviews, or a committed review's marker is left to repair; it names its `kind` (`replace`, `takeover`, or `repair`) and the `location` that wrote it (an optional field, so earlier intents still decode) | `workflow/review` | `workflow/review` (Binding), under the state root |
| `exports/*.zip` | `records` | `records`; never pruned with the seal |
| `ship:<sessionID>` | `workflow/ship` | `workflow/ship`, by the ship's actor, in plugin storage |
| `ship-attach:<sessionID>`: the seal of an attach in flight, from its intent until the chain holds the seal or the ship gave it up | `workflow/ship` | `workflow/ship`, by the ship's actor, in plugin storage |
| `directorate.json` | `feature/settings` | `feature/settings`, one save per file at a time, refused if the file changed since it was read |

### Names, copy, defaults, and errors

- **Names.** Agent ids live on `Agent`. Tool names live with the tool that registers them, once: the adapter hands each tool body the name it registered under, and the body builds its `ToolCall` from it. Neither is ever renamed: both are stored and host-facing.
- **Copy.** Phase headers (`DIRECTORATE // WINDOW`, `EVACUATION`, `LOCKDOWN`) and each phase's name in refusals live with `Phase` in `workflow/review/window.ts`; each agent's per-phase orders live on its `Agent`; each tool's description and gate text live with their slice.
- **Defaults.** Owners publish defaults: minutes per mode and the panel factor (`DEFAULT_BUDGET`, `PANEL_BUDGET_FACTOR`) and the default mode and scope (`DEFAULT_MODE`, `DEFAULT_REVIEW_SCOPE`) in `review`, the default seats (`DEFAULT_PANEL`) in `dispatch`. Settings only resolves precedence.
- **Errors.** Each slice defines branded `Schema.TaggedError`s for its expected failures, each with the `message` the model reads. The tool adapter in `platform/` maps them to tool output; there is no shared `ReviewError`. The Mailroom's own (`AskTimedOut`, `NotAdmitted`, `WriterStopped`, `MailroomClosed`, `ClaimContested`) and the Station's (`ServerElsewhere`, `LeaseUnavailable`, `StationNotReady`) tell the model what to do next: try again, read again, or use the other server.

### Where the code departs from the plan

Each departure from the approved plan, with its reason:

- **A heartbeat lease, not an OS lock.** The plan preferred a kernel-owned exclusive lock (`flock`, `LockFileEx`). Neither runtime offers one everywhere without a native addon, and the package ships TypeScript source with no build step: `node:fs` has no `flock`, Bun's `bun:ffi` lock is invisible to a Node process, and `O_EXLOCK` exists only on macOS and the BSDs. So every process keeps to the `server.lease` file (`records/lease.ts`). The cost: a crashed holder is reclaimed at once only when its pid is gone on this host, otherwise after 90 seconds, and a holder stopped for more than 90 seconds loses the lease.
- **The stalled-Liaison probe waits for the watch after a restart.** See [Invariant W](#invariant-w-commit-then-adopt): the host restores the executions it suspended, so a probe at once would find a Liaison about to resume looking stalled.
- **`status` is answered by the Ship Office from storage.** The plan answered it in the Ship actor. A command to the actor waits behind the job in flight, so the Office reads `ship:<sessionID>` itself (or the live actor's committed ship when storage does not answer in time), writes nothing, and never claims.
- **Settings saves take turns on `processLock`.** The plan named the per-activation `keyedLock`; two Locations, or a reload's old and new activations, share one process and one `directorate.json`, so the permit is process-wide.

What the plan settled and the code keeps: the door's pure mutations are closures (`transact`, plan decision 4), so each door job waits on the actor's desk, because a closure is not Schema data and cannot sit in the machine's context; dispatch's settlement is a pure machine rebuilt from the stored run for each step, never a live actor per run; `openReview` stays in `seal/`, and the Review actor's `capturing` calls it to commit the first seal and ledger as one pair; and plan §3's plain-Effect pieces (the pair journal, retention, the settings save, the settings dialog) are plain Effect, listed with the rest in [Three forces](#three-forces).

## Tools, hooks, and commands

Each tool declares the agents that keep it once the budget locks (`lockdown` on `DefineTool`; none by default). The `ToolCatalog` collects those declarations at registration. The door's lockdown check and the lockdown tool stripping in `agents/` both read it. A tool declared `harness: false` is not part of the review harness, so agents outside The Directorate keep it. Every tool and command first passes the `Gate`: it waits until the activation holds the lease and has booted, at most 120 seconds (then `StationNotReady`, which also names a boot scan that failed), and fails with `ServerElsewhere` on standby or `MailroomClosed` while the activation closes.

| Tool | Slice | Reaches the seal through | Kept at lockdown by (`lockdown`) |
| --- | --- | --- | --- |
| `directorate_seal` | `workflow/review` | the session's Binding: a new review or re-check is captured by its Review actor; `mutate` as `Takeover` (resume); `autoReport` (abandon) | none |
| `directorate_refresh` | `workflow/review` | `ReviewBureau.refresh` (the review's `refreshing` state, the door's guards), owner-only | none |
| `directorate_diff` | `seal` | `mutate`, `reported: "shown"` | none |
| `directorate_coverage` | `seal` | `mutate`, owner-only | none |
| `directorate_read`, `directorate_ls`, `directorate_grep`, `directorate_history` | `seal` | `sealFor`: no actor, no guards | none |
| `directorate_ledger_add` | `feature/ledger` | `mutate` | Auditor, Seat |
| `directorate_ledger_verdict` | `feature/ledger` | `mutate` | Compliance |
| `directorate_ledger_list` | `feature/ledger` | `sealFor`: no actor, no guards | Liaison, Compliance |
| `directorate_note` | `feature/ledger` | `mutate` | Liaison, Auditor, Seat |
| `directorate_report` | `feature/report` | `Sessions.report` (the review's `filing` state, the door's guards), owner-only, `reported: "shown"`, **lockdown-exempt** | Liaison |
| `directorate_wait` | `feature/dispatch` | `read`, owner-only, **lockdown-exempt**, then `observe` | none |
| `directorate_configure` | `feature/settings` | no seal (`harness: false`) | none |
| `directorate_export`, `directorate_export_list` | `records` | `ActiveSeal` (`quiesced` for the copy) and `Records`, no door (`harness: false`) | none |

`directorate_report` and `directorate_wait` are exempt from the door's lockdown check, because they must keep working once the budget locks: filing, and waiting on runs. `directorate_wait` declares no agent, so the session prefix still strips it at lockdown; the exemption lets a call from a step that began before the deadline finish.

| Hook, command, or live work | Slice |
| --- | --- |
| `permission.evaluate` | `feature/agents` |
| Session prefix hook, one per request kind (`context`, `compaction`, `generate`), so one seal load and one pass | `workflow/review` (`sessionPrefix`), composing the next three rows in this order |
| 1. Harness withholding: an agent outside The Directorate loses the review-harness tools, and the hook stops there | `feature/agents` (`withholdHarness`) |
| 2. The Liaison's `[directorate settings]` line, frozen per open review | `workflow/review` (the Review actor's `open.settings`, through `ReviewBureau.settingsLine`) |
| 3. Once the active seal's budget locks: the lockdown notice and tool stripping | `feature/agents` (`lockdown`) |
| Subagent `execute.before` / `execute.after`; the review's share of each session event (`applySessionEvent`) | `feature/dispatch` |
| The server lease, the boot scan, the one ordered session-event tap, draining on close or `location.shutdown` | `platform` (`Station`), through `StationDuties` |
| The budget clock, the deadline filing, run reconciliation, the recovery wake, the filing epilogue | `workflow/review` (the Review actor) |
| A session's custody changes and their repair after a crash | `workflow/review` (the Binding actor) |
| `/directorate-review` | `workflow/review` |
| `/directorate-ship`, its `context` and `experimental.idle` hooks, its share of each session event | `workflow/ship` (the Ship actor) |
| `/directorate-export` | `records` |
| `/directorate-configure` | `tui.ts`, `gui.ts` via `feature/settings` |

Ship's own `context` hook is registered before the session prefix hook, so it runs first. **No Directorate hook waits more than 10 seconds.** A hook body runs under one deadline, 10 seconds from its start (`asHook` in `platform/mailroom.ts`, applied by the adapter's `hook`): the `Gate`, every host, plugin-storage, and local-disk read (a seal, the settings), and every wait on a review or a ship draw on it (`beforeHookDeadline`), so the waits of one hook add up to 10 seconds, not 10 each (`test/hook-bounds.test.ts` wedges the host, plugin storage, and the filesystem in turn, and checks each hook on the test clock: blocked, the clock moves to its deadline, and it has returned). On standby, while closing, or still starting at that deadline a hook does nothing. A review's write is posted on its Pump and belongs to the activation, a ship's event is admitted to its actor's inbox, and the subagent after-hook's origin lookup never brings a review up or claims one. **The common case waits for nothing:** `Sessions.hinted` first asks the review the session's hint names for its committed seal, from its actor running here (`peek`: no host read, no disk read), and only when none runs here, or it no longer counts the session in, reads the session's marker and the seal. **Budget enforcement fails closed:** when the review of a Directorate dispatch or of a Directorate agent's request cannot be confirmed within the deadline, the dispatch is refused and the request built as at lockdown; a session outside The Directorate keeps the host's rules. When a wait is cut short the hook takes its outcome, logged as a warning (`pastHookDeadline`):

| Hook | What it waits on | When the deadline cuts it short |
| --- | --- | --- |
| `permission.evaluate` | the session's record (a request that names no agent); its review (`Sessions.hinted`) | the caller is refused, as one the host cannot name always was; a Directorate dispatch (a Directorate subagent, or any subagent a Directorate agent launches: the agent the request names or, when it names none, the session's) is refused with a retryable reason ("could not confirm this review's budget … dispatch it again"); any other launch, one whose unnamed caller's record did not come in time included, is left to the host's own rules, as with no review found |
| `session.context`, `compaction`, `generate` (prefix) | its review (`Sessions.hinted`); the session's directory; the review's frozen settings line; the settings read unfrozen from disk | a Directorate agent's request whose review was not resolved is built as at lockdown for that request only: only the tools the agent keeps at lockdown, and a notice that the budget could not be confirmed (not that it is spent); its tool list differs from the request before it, so it invalidates the prompt cache for that request and the next; it applies to a Directorate agent with no review yet too (a Liaison that has not sealed loses `directorate_seal` for that request); without the frozen line, the settings are read unfrozen, and past the deadline the request goes without the line; a request outside The Directorate is untouched |
| Ship's `context` | the ship as plugin storage holds it; its actor's render | the request goes without the ship's plan |
| Ship's `experimental.idle` | the ship as plugin storage holds it; its actor admitting the idle | nothing is delivered: the ship reconciles on its own watch |
| subagent `execute.before` | its review (`Sessions.hinted`); the launch's registration; for a resumed child's tool call, its review's seal from disk | the launch goes as the host sent it (no seat model); a registration still queued commits in its turn, and the child links from `session.created`; a resumed child is marked running at its next tool call |
| subagent `execute.after` | the call's origin; its review (`Sessions.hinted`); a reported review's seal from disk, then stopping its unowned child; the result's write | the result is recorded without its launch's origin check; the review the call was launched for reconciles from the host's record; a child of a reported review is left running; a write still queued commits in its turn |

**No hook scans the store.** Hooks look a session's review up with `Sessions.hinted`: the hinted review's live actor here, then the session's own hint, its marker, then its parent's hint and marker, each host and disk read bounded, and never the store scan `Sessions.active` falls back to for a dispatched session whose Liaison was taken over. Such a session is found by its own hint, set when it was linked, returned, or called a tool, which survives a takeover; after a restart, boot adoption hints every open home review's Liaison and dispatched sessions to it again (`Claims.rehintSeal`, which never replaces a hint the process holds), so the live-actor answer covers them too. A tool or the tap keeps the authoritative `active` under its own deadline. Command and tool transforms, and agent and skill registration, only edit the host's lists; the settings RPC is a command, not a hook: it passes the `Gate` under a tool's deadline (`test/hook-bounds.test.ts`, `test/dispatch-hook-deadline.test.ts`, `test/dispatch-origin.test.ts`).

## Modeling

The mechanics are in [`src/AGENTS.md`](src/AGENTS.md). The architectural choices:

- **Value objects** are immutable, compared by value, and rebuilt on change: `Agent`, `Window`, `Target`, `Seat`, `Verdict`, `Note`. They are branded `Schema.Class`es.
- **Entities** have identity and a lifecycle: `Seal`, `Region`, `Dispatch`, `Entry`, ship state.
- **One class when the shape does not change.** `Dispatch`, `ShipState`, and `Entry` each carry the same fields across their lifecycle and store `status` directly. Named transitions decide when and how those fields change.
- **Use a tagged union when the shape varies.** Ship's step variants track different data. `StepFromStored` still reads and writes the existing text format.
- **Stored field groups and codecs are named for the stored shape.** `Containment`, `Custody`, `StoredWindow`, and `Protocol` are non-class schemas without the `Schema` suffix: each is a fixed piece of a stored contract, not a domain type.
- **Specifications** are named pure predicates on primitives: the protocol gates, decision authority, and access policy. Test them without services.
- **Application services stay inside the aggregate.** Refresh reopens ledger entries, carries coverage marks, and clears drift in one transition, one command to the review's actor. It does not publish events to do it.
- **Live machines own time and sequence; transitions own data.** The live machines decide _when_ something happens and _who_ writes (waiting, timers, handovers, draining); the pure transitions they invoke decide _what_ changes. A machine's context is Schema data only, and what it cannot hold (reply Deferreds, door jobs, cancellation latches) sits on its desk, a service its Layer provides.
- **Events cross aggregates.** Ship reacts to host events and to the review's saved Directive; it never writes the seal itself, only asks the review's actor to stamp it.

## Vocabulary

Folder and type names use the operational words that stored files, tool names, and types already use. THEME's terms are the glossary and appear in copy and in each entry module's header comment.

| Code | THEME copy |
| --- | --- |
| `seal/`, `Seal` | Containment, Containment Seal |
| `feature/ledger/`, `Ledger`, `Entry` | Dossier; Verified Findings, Unverified Leads |
| `feature/report/` | Directorate Directive, protocol holds |
| `feature/dispatch/`, `Dispatch` | Auditors, Seats, Compliance; Active Personnel |
| `Seat` (assignment) | Directorate Seat (panel model) |
| `Phase` | Window, Evacuation, Lockdown |
| `feature/settings/` scopes | Global Charter, Local Jurisdiction |

| DDD idea | Here |
| --- | --- |
| Bounded context | one slice directory |
| Knowledge vs operational level | `feature/agents` vs `feature/dispatch` |
| Aggregate and consistency boundary | the Review: `Seal` + `Ledger`, one live Review actor, one door; the ship: `ship:<sessionID>`, one live Ship actor |
| Repository | `records/` (`Records`) |
| Port | `Sessions`, declared by `seal/`, and `ActiveSeal`, declared by `records/`, both provided by `workflow/review`; `StationDuties`, declared by `platform/`, provided by `index.ts`; registration parameters wired by `index.ts` |
| Adapter to the host | `platform/`'s tool and hook adapter (`actor`, `ToolCatalog`, error mapping) and the Station's event tap; host types never reach a primitive |
| Shared kernel | `exclusions.ts`, `Phase` |
| Published language | `seal.json`, `ledger.json`, `directorate.json`, ship state, the settings RPC, the tool and agent names |
| Subdomains | core: `seal`, `review`, `dispatch`, `ledger`, `report`; supporting: `agents`, `ship`, `settings`; generic: `records`, `platform` |

## Verification

`bun run check` runs lint, formatting, type checking, and every test. Three tests guard the architecture and the contracts:

- **`test/architecture.test.ts`** checks the structure:
  - imports follow the bands, primitives import only primitives (and `effect`), and no slice imports another slice's internal module;
  - there are no value-import cycles;
  - every slice has its entry, and every slice entry and package entry loads alone in a fresh Node process;
  - `gui.ts`, `tui.ts`, and `rpc.ts` reach only `effect` and the packages their hosts supply, statically, and the built `dist/gui-experimental.cjs` requires only `effect` and `@opencode/plugin/{gui,rpc}`;
  - the only files directly in `src/` are the root modules and `AGENTS.md`;
  - no slice module uses `export *` or re-exports a namespace;
  - the slice manifests list exactly the modules under `src/`, mark the primitives with `*`, and generate the [Layout](#layout) block.
- **`test/contracts.test.ts`** checks the stored contracts. Fixtures under `test/stored/` for `seal.json`, `ledger.json`, `directorate.json`, and each ship state round-trip byte for byte. Hand-edited `directorate.json` fixtures re-encode to their normalized `*.expected.json` goldens. The first fixture of each contract sets every encoded field, and the fixtures together cover every shape-changing union member. A `Seal` whose Window breaks `windowCheck` fails to decode, so the check survives composition.
- **`test/surface.test.ts`** checks the host-facing surface against `test/stored/surface.json`: tools in order with their input JSON Schemas, commands, agents, skills, RPC, hooks, and event subscriptions.

The live machines rest on runtime behavior of `@xstate/effect` that its types do not promise, so tripwire tests pin each assumption and fail if an upgrade changes it:

- **`test/xstate-effect-lifecycle.test.ts`**: closing an actor's Scope waits for an uninterruptible invocation and delivers no `onDone` (Invariant W); `sendAndAwait` resolves after the synchronous transition, not after the invocation it starts (why replies travel on Channels); a parallel `context` region answers a render while `progress.submitting` waits; a spawned child is a plain XState actor, not an `EffectActor` (why long-lived actors are created with `createEffectActor`).
- **`test/xstate-effect-timers.test.ts`**: an `after` delay reads context and is re-armed on re-entry under `TestClock`; `always` re-evaluates after a targetless `onDone`; a timer in one parallel region does not restart a sibling's invocation.
- **`test/xstate-effect-stream.test.ts`**: the gated event stream pulls item N + 1 only after item N was handled. Its negative control runs the same stream without the gate and shows it relays ahead and that a busy parent silently drops the items, which is why the Station's tap is gated.
- **`test/xstate-effect-requirements.test.ts`** and **`test/xstate-effect-shutdown.test.ts`**: `createEffectActor` still infers every service of a machine as deep as the Ship's; a plugin may subscribe to `location.shutdown`.

The protocol around them has its own tests: `test/claims.test.ts` (exclusive claims, fencing and forgetting a drained activation's fence, bounded session and launch hints, the change bulletin, two module copies sharing one table), `test/mailroom.test.ts` (typed answers, busy re-offers, rehydration, cooperative cancel, FIFO per key, deadlines that fail an ask at once and bound `tell` and `observe`, an answered ask that returns at its deadline while its actor stays busy, demand handover, a handover and a close or stand-down waiting for a hydration, a hydration whose claim another holder took going no further, the close cap, the close waiting for every posted command to be heard, `direct` and `actor`, the Pump's announce on release, an actor told it is being stopped before a close or stand-down, and its 10-second grace to flush, dead letters), `test/records-lease.test.ts` (shared holding, a second process refused and taking over, heartbeat and stale and dead-pid reclaim, a custom root also taking the default root's lease, a holding placed by one module copy outliving that copy's activation while another copy holds it, no copy retaining a holding its last user let go, and every heartbeat stepped and checked on the test clock), `test/station.test.ts` (standby with inert hooks and `ServerElsewhere`, a lost lease stopping every writer, resubscription with a gap reconcile, draining on `location.shutdown`, an overlapping reload handing a review over and keeping it through an event both activations hear), `test/station-tap.test.ts` (the Station over duties a test drives: subscribe before the gap, bounded shares marking what they touched to reconcile, a superseded tap, one handling per event, the Gate's deadlines, a failed boot scan retried, a boot's wait for a stand-down bounded at 30 seconds), `test/tap-shares.test.ts` (each share's done-or-failed rule end to end, `missed` marking exactly the aggregate of the share that failed, and a review write that never reached its review, or was interrupted unheard, owing its event, applied again before the next one; past 512 owed events the oldest goes, its review still owed a reconciliation), `test/owed-events.test.ts` (an owed event applied again only by its own Location's tap, at the Station and end to end across two Locations; kept 10 minutes at most; the gap first, never starved by the replay, and both within one share deadline; the event an interrupted replay had in hand still owed; another Location's owed reconciliations, hand-overs, and launch hints left alone), `test/review-actor*.test.ts` (with `test/review-actor-port.test.ts` running the `Sessions` port's contract suite, `test/sessions-port.ts`, against the bureau), `test/review-filing.test.ts` (`filing` and `refreshing` as states), `test/review-rehydrate.test.ts`, `test/review-bulletin.test.ts`, `test/review-launches.test.ts`, `test/review-observe-handover.test.ts`, `test/review-wake-bound.test.ts`, `test/home-adoption.test.ts` (two Locations: no adoption across them), `test/binding.test.ts` and `test/binding-markers.test.ts` (the marker's one writer), `test/dispatch-hook-deadline.test.ts` (a launch hook still waiting at 9 seconds of the test clock and returned at 10), `test/hook-bounds.test.ts` (every hook returns within 10 seconds when the host, plugin storage, or the local disk never answers, with its outcome; a Directorate dispatch and request decided at once from the review's live actor, and, when the review cannot be confirmed, refused or built as at lockdown, for a locked and an unlocked review alike; a dispatch whose request names no agent judged by the session's agent, an unnamed caller the host does not name in time never refused for it; a session outside The Directorate keeping the host's rules; and none scans the store, even for a dispatched session after a takeover and a restart), `test/dispatch-origin.test.ts` (the subagent after-hook returns within 10 seconds while another activation holds its review, busy, which keeps the writer, with its launch hint or after it was evicted, scanning no store; the result it posted settles the launch once the review is free), `test/review-boot.test.ts` (a boot whose adoptions a standing-down activation refused fails and adopts once it takes commands again; the gap marks every home review without waiting for one held elsewhere), `test/ship-yield.test.ts` (a ship stopped with each kind of job-starting event still queued hands it to its successor, which ends as if it had been applied), `test/ship-handover.test.ts` (a reload hands a ship's half-read job and its inbox to the next activation's ship), `test/ship-landed.test.ts` (a plugin-storage write the host holds keeps the ship's claim and the server lease until it lands), `test/machines-matrix.test.ts` (the event × state matrix), `test/settings-standby.test.ts`, `test/ship-actor.test.ts` (render during an automatic admission, handover, reload), `test/ship-inbox.test.ts` (status and host events never wait behind a job, a deletion goes first), `test/ship-bounds.test.ts` (a wedged review or plugin storage never holds a close; an attach a stop cut short, or a stamp that lands late, is decided by the review), and `test/chaos.test.ts` (closing an activation, or losing the lease, mid pair commit lands the commit whole, and the writer keeps its review until it does). **Dead letters.** Every test that registers `afterEach(verifyLogs)` (`test/logs.ts`), and every test that builds a plugin through the harness, fails if an actor a Mailroom fronts rejected an event during it (a dead letter, as `system.onRejectedEvent` reports it: an event sent to a stopped actor, an external event its schemas refuse, or an internal event sent from outside its owner), unless the test declared one on purpose. An event a state simply does not handle is not a dead letter: XState drops it silently, so the dead-letter count cannot see it. `test/machines-matrix.test.ts` enumerates it instead (see below), and it is kept out by construction: every event a machine may receive while busy is handled in every state it may arrive in, on the root where it may come at any time (Binding's `cancel`, `YIELD`, and `CLEAR_MARKER_IF`; Ship's `RECONCILE`, its cancel latch, and every job-starting event, admitted into its inbox in any state; the Review's `RECONCILE`, `LAUNCH`, `TAKE_ORIGIN`, `YIELD`, and `cancel`), and each command state answers even when there is nothing to do ([`src/AGENTS.md`](src/AGENTS.md)). Targeted tests show it for the events that arrive mid-job (`test/ship-inbox.test.ts`, the gap told to a busy ship in `test/ship-actor.test.ts`, the clears a busy Binding keeps in `test/binding-markers.test.ts`); `test/machines-matrix.test.ts` enumerates every (event × state) pair of the eight machines. `test/smoke-bun.test.ts` runs `test/smoke-bun.ts` under Bun's own runner when `bun` is on the PATH (`bun run smoke:bun`): one activation leases, boots, serves the Review and Ship actors, and gives the lease up as it closes. `test/dispatch-stands.test.ts` pins the last-message check in dispatch's recovery on its own, because removing it does not fail the seeded property suite.

**`test/statecharts-conformance.test.ts`** keeps the [statechart atlas](src/statecharts/README.md) honest about the live machines: it walks each machine's state tree with `xstate/graph` and fails unless the chart that draws it whole (06 Binding, 28 Station, 30 Review, 31 Ship, 33 the Pump, 34 the activation, 35 the lease holding, 36 the observer) names exactly the same states, and fails if `src/` defines a machine it does not list (the settlement machine, drawn in part, is the one named exception). It compares state names only, not transitions or layout. **`test/statecharts-citations.test.ts`** resolves each [citation](src/statecharts/README.md#citations) to exactly one code line under `src/` or `test/`. Moving that line preserves the link; renaming or duplicating the anchor requires updating the chart. The renderer uses the same resolver.

**`test/machines-matrix.test.ts`** checks the event × state matrix of all eight machines: every event a machine's schema declares is handled in every configuration it can be in (each leaf of each region, crossed across parallel regions), by that configuration's states or their ancestors, or the pair is on a reasoned allow-list of pairs that cannot arrive. The list holds three rules: the Pump offers a command only to an actor that is not busy (Review's `AUTO_REPORT`, `REFRESH`, `REPORT`, `STORE_CHANGED`, and `TRANSACT`, and Binding's `START`, in a configuration tagged `busy`); Review's `restore` is eventless, its `always` leaving it in the step that enters it; and the Station's `SUBSCRIBED` and `ITEM` come only from its own gated event stream, in `active.tap.subscribing.opening` and `active.tap.subscribing.idle`. A state added without a root event's handler fails here instead of dropping the event.

**Negative controls.** [`test/controls/RESULTS.md`](test/controls/RESULTS.md) records, for each safety rule of the live machines, one mutation that breaks it and the tests that catch it: plan §7's six controls, one per Directive finding and lead, the conformance audit's items, the integration's share, direct-send, announce, stamp, arming, and home-adoption rules, and the final audit's: the hook's origin lookup taking no writer, the boot waiting for an open activation and failing on a refused adoption, a stopping ship's inbox handed over, an undelivered tap write owed again, the gap waiting on no review, a ship's claim waiting for its storage writes, Binding rebuilding hints, `dropSealHint`'s compare, refresh and both filings in their own states, one handling per event across overlapping activations and across Locations, typed admission failures, the lease surviving its placing copy, and the event matrix; and the hook rules: every host and plugin-storage read on a hook path bounded by the hook's deadline (H2, H2b, H2c), no store scan on a hook path (H3), and boot rebuilding the hints a hook needs (H4); and the acceptance audit's (Q): an owed event applied again only by its own Location's tap (Q1), the replay and the gap within one share deadline (Q2), every local-disk read on a hook path bounded too (Q3, Q3b, Q3c), budget enforcement failing closed and the live answer that needs no wait (Q4, Q4b, Q4c), no copy retaining a lease holding let go (Q5), a posted command heard before its activation's root closes, an interrupted one owing its event (Q6, Q6b), the boot's bounded wait for a stand-down (Q7), the heartbeat as the holding machine's own timer (Q8), and a released claim forgetting the handover asked of its holder (Q9); and the docs truth pass's (V): the owed events' 512 cap (V1), the launch hints' 4096 cap (V2), and the Pump's 10-second grace to flush (V3); and the second acceptance audit's (W): the gap first, never starved by the replay (W1), the event an interrupted replay had in hand still owed (W2), a dispatch whose request names no agent judged by the session's agent (W3), and the close's 30-second cap and the hook's 10-second deadline asserted to the second where a test claims them (W4, W5): 86 controls, none caught by a harness timeout: each guard fails on an assertion that names the rule, and a timing rule's guard on the test clock at the bound itself, so a nearby wrong value fails it too (A1, F1, and L4 are checked still waiting at 9 seconds and done at 10, V3 still flushing a millisecond before 10 seconds and stopped at 10; A1's mutation is an 11-second wait; Q2's and Q7's are twice the bound). N4's refresh races an in-test real-time deadline of 10 seconds, and N4b's and N4c's fail on the first busy state the command entered, though the misrouted actor then holds its test's close for the 30-second cap. `bun run controls` (from this package; `node test/controls/run.ts`) copies the package to a throwaway directory per control, applies the mutation, which must match its target exactly once (or the control fails as `mutation no longer applies`), runs only the guarding tests, which must fail, and runs the same tests unmutated as the baseline, which must pass; it rewrites `RESULTS.md`, with a property suite's replay token where one failed, and exits non-zero if any control is not caught, no longer applies, or the baseline is red. `--only <ids>` runs some controls (leaving `RESULTS.md` alone), `--survey <files>` runs whole files under a mutation to find a guard, and `--keep` and `--verbose` help debug one.

Lint guards three modeling rules of [`src/AGENTS.md`](src/AGENTS.md) for everything under `src/`. The rules live in `tools/oxlint/directorate/` at the repository root and are enabled in the root `oxlint.config.ts`, beside one rule `@xstate/effect` ships:

- **`directorate/no-name-comparison`**: a name is never compared raw (`x === "name"`, `case "name":`, `["a", "b"].includes(x)`); plain text such as `""` or `".."` may be.
- **`directorate/no-handwritten-object-type`**: no object type literals or interfaces, except the class brand, a generic slot, and a pure function bag.
- **`directorate/no-agent-id-in-string`**: an agent id is spelled only in `feature/agents/agent.ts`; the config reads the ids from `AgentIdSchema`.
- **`xstate-effect/no-inline-effect`**: an Effect returned from an inline enqueue callback, or inline Effect logic handed to `enq.spawn`, is silently discarded, so a machine's Effect work is a registered action or actor (`setupEffect({ actions, actors })`).

What is **not** mechanically checked:

- Field-group ownership: which transition may call which `with<Group>` method, and that every write goes through the door.
- Primitive purity beyond imports: a primitive could still run an Effect or hold module state.
- Invariant W itself: that a commit effect is uninterruptible, answers inside its region, and hands back only what it wrote. The lifecycle tripwire, the chaos test, and the negative controls catch the consequences, not every effect.
- That the ask DAG stays acyclic: a new edge from Review to Ship or Binding would compile and deadlock.

## Where new code goes

- **A new tool:** in the slice that owns what it changes, registered from that slice's tool registration and added to the tool list in `index.ts` (its position is part of the prompt prefix). Declare its `lockdown` agents. Write through `Sessions.mutate` with a `ToolCall`, and update `test/stored/surface.json`.
- **A new stored field on the seal:** in the owning field group (`Containment` in `seal/record.ts`, under `Pins` if the review sets it at sealing or `Captured` if capture writes it; `StoredWindow`, `Custody`, `Protocol`, or the `Dispatch` record), optional, or with a decoding default (`Schema.withDecodingDefaultKey`) so seals already written decode. Change it only through that owner's transitions and its `with<Group>` method, and add it to `test/stored/seal.json` (the first fixture of each contract must set every encoded field).
- **A new host hook:** in the slice that owns the behavior, registered from its entry. If it needs a higher slice or a sibling, take a registration parameter and wire it in `index.ts`. Work on the session prefix goes into `sessionPrefix`'s order, not a new prefix hook. Update `test/stored/surface.json`.
- **A new setting:** in `SettingsSchema` (`feature/settings/file.ts`, a GUI-safe primitive). The owning slice publishes its default; settings only resolves precedence. Add fixtures under `test/stored/`.
- **A new agent rule:** on `Agent` in `feature/agents/agent.ts`, as data (`orders`, `dispatches`, `launchableIn`) or a method, with permission checks in `feature/agents/access.ts`. Never keep a name-keyed table beside it.
- **A new command to a live machine:** an event in the machine's `schemas.events` carrying a `requestId`; a transition from each state that can take it that records `accepted: event.requestId` and moves to a state tagged `busy`; that state's registered actor does the work and answers on the family's reply Channel (`mailroom.channel`, kept on the desk); `cancel` handled in every busy state (it trips the latch, never leaves a committing state); and every state the event can arrive in handles it, even if only to answer that there is nothing to do. Ask it through the Office (`office.ask(channel, key, (requestId) => event)`), never with a bare `send`, and only along the [ask DAG](#one-server-many-activations).
- **A new live machine, or a new state:** a `setupEffect` machine hosted by `createEffectActor` (never spawned), its context Schema data, its effects registered actors. Add it to `test/machines-matrix.test.ts` (with a reasoned rule for any pair that cannot arrive) and draw it whole in the atlas, listed in `test/statecharts-conformance.test.ts` and the atlas README; a new state goes into its whole chart.
- **A new timer:** a named delay in `setupEffect({ delays })` read from context, used in an `after` of the region that owns it; re-arm it by re-entering that state when what it reads changes (`WINDOW_CHANGED`). Timers run on the Effect `Clock`, so tests drive them with `TestClock`, never with real sleeps.
- **A new commit effect:** a registered actor logic whose write runs under [Invariant W](#invariant-w-commit-then-adopt): uninterruptible from intent to outcome, answering its caller inside that region, every host call bounded, and handing back only what it committed for `onDone` to adopt. For a review, write through `Records.commit`; for a ship, through the desk's per-session write.
