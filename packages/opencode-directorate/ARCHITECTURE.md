# Architecture

`src/` is an Effect Schema–first model organized as vertical slices, with ideas borrowed from Domain-Driven Design. This document is the ownership map: which slices exist, what each owns, how they may depend on each other, and which code may change which part of a review. `test/architecture.test.ts` holds the code to the mechanical parts of it ([Verification](#verification) lists what is and is not checked).

[`src/AGENTS.md`](src/AGENTS.md) holds the Effect mechanics (branded classes, tagged unions, decoding, numbers). [`THEME.md`](THEME.md) holds the voice. This file holds the shape.

## Two forces

Two constraints decide most of the shape.

1. **The seal is one stored record with many owners.** `seal.json` holds about 40 fields, changed by several concerns: what was sealed, who read what, the time window, who holds the review, which subagents ran, what the Directive said, and which ship loop the review belongs to. Its encoded shape is a compatibility contract and must stay flat. So the record is _composed_ from field groups that each concern owns, and every write goes through one guarded door.
2. **The settings GUI bundle must stay `effect`-only.** `gui.ts` and `tui.ts` run the configure flow in the app, not on the server. The desktop app supplies only `effect` and `@opencode/plugin/{gui,rpc}` (the terminal app supplies `@opencode/plugin/{tui,rpc}`). So the settings schemas, and every schema they reach, must be importable without pulling in a service or a host package.

Both lead to the same rule: **schemas live in primitive modules, which import no service.** The seal record and the GUI import primitives only; services and host-facing behavior sit in each slice's entry and internal modules.

## Layout

```text
src/
├── index.ts                composition root: builds the Layers, runs each slice's registration in order, owns the tool list and command transforms, wires slices to each other, and starts the activation's Station
├── tui.ts · gui.ts · rpc.ts package entries (rpc.ts re-exports feature/settings/rpc.ts by name)
├── exclusions.ts*          shared kernel: withheld paths, dependency directories, scope matching
├── platform/               process and host capabilities, and the OpenCode adapter
│   ├── platform.ts         entry: nodeLayer, Git, Worktree, Host, ProcessIdentity, host-record readers, keyed lock, claims, mailroom, station, tool adapter
│   ├── stored.ts*          Time · Count · sortedFields · invalid
│   ├── error.ts* · utf8.ts* · hash.ts
│   ├── host-id.ts*         SessionIdSchema · MessageIdSchema · CallIdSchema: the host's ids, mirrored
│   ├── git.ts · command.ts · worktree.ts · host.ts · process-identity.ts
│   ├── host-record.ts      activity · turns · locationKey · createdAt
│   ├── keyed-lock.ts       in-process keyedLock: one permit per key (a settings path, a session's marker, a ship's record), evicted when its last user leaves
│   ├── claims.ts           the process-wide Claims table on globalThis: one live writer per review, ship, and session binding, and session hints
│   ├── mailroom.ts         Mailroom: Offices of Pumps fronting each activation's actors, typed ask over reply Channels, tell, peek, observe
│   ├── station.ts          Station: the activation's lease, boot scan, and backpressured event tap; the Gate tools, commands, and hooks pass
│   └── tool.ts             adapter (tools and hooks) · DefineTool · ToolCatalog · actor · error → model text
├── records/                review records: where they live, how long they stay, how they leave
│   ├── records.ts          entry: Records, StateRoot, ServerLease, the ActiveSeal port, export tools and command
│   ├── repository.ts       atomic replace, the commit.json pair journal, open · commit · version · settle; it takes no lock
│   ├── retention.ts · state-root.ts
│   ├── lease.ts            single-server lease (default root + StateRoot)
│   ├── active-seal.ts      the ActiveSeal port (the Review bureau provides it)
│   └── export.ts · export-tools.ts · archive.ts
├── seal/                   Containment: the Review aggregate root
│   ├── seal.ts             entry: Sessions and the door, its writers, openReview, read tools, capture
│   ├── record.ts* · seal-id.ts* · target.ts* · region.ts* · coverage.ts*
│   ├── door.ts*            the door's writers, revision schemas, tagged refusals, and pure admit()
│   ├── sessions.ts         the Sessions port (session ↔ seal bindings, the door, observe, launch origins), the door's shared steps, done(), and openReview
│   └── capture.ts · ends.ts · diff.ts · content.ts · views.ts · tools.ts · repo-path.ts*
├── feature/
│   ├── agents/             agents.ts · agent.ts* · registration.ts · access.ts
│   ├── dispatch/           dispatch.ts · lifecycle.ts* · seat.ts* · events.ts · launch.ts · settlement.ts · wait.ts
│   ├── ledger/             ledger.ts · entry.ts* · decide.ts* · show.ts* · tools.ts
│   ├── report/             report.ts · directive.ts* · gates.ts* · render.ts* · filing.ts
│   └── settings/           settings.ts · file.ts* · configure-flow.ts* · configure-client.ts* · rpc.ts* · store.ts · configure.ts
└── workflow/
    ├── review/             review.ts · window.ts* · custody.ts* · request.ts* · ship-link.ts* · actor.ts · logic.ts · bureau.ts · binding.ts · lifecycle.ts · interrupted.ts · tools.ts · command.ts · prefix.ts
    └── ship/               ship.ts · state.ts* · step.ts* · handoff.ts* · actor.ts · logic.ts · office.ts · evidence.ts · command.ts · storage.ts
```

`*` marks a **primitive module** (`PRIMITIVE_MODULES` in `test/architecture-graph.ts`). In each slice directory, the module named for the directory is its **entry**; every other unmarked module is **internal** to the slice. The test fails if this block and the tree disagree: every `.ts` file under `src/` must appear here, and the `*` marks must equal `PRIMITIVE_MODULES`.

## Slice anatomy

A slice is a directory named for one bounded context. It has two public surfaces:

| Surface | File | Contains | Imports | Imported by |
| --- | --- | --- | --- | --- |
| **Primitives** | any `*`-marked module | Schema classes, literals, tagged unions, tagged errors, functions and methods over them, prompt copy, defaults | `effect`, `effect/*`, and other primitive modules | anyone: other slices, the seal record, the package entries, the GUI bundle |
| **Entry** | `<slice>/<slice>.ts` | named re-exports: its `Context.Service` and `Layer`, its registrations (`registerReport`, `reviewTools`, `ledgerTools`, `registerDispatch`, …), and the workflows other slices call | its own slice, primitives, and the entries of lower bands | slices in higher bands and `index.ts` |

The rules behind the table:

- **Primitives.** A primitive imports only `effect`, `effect/*`, and other primitive modules. One exception: `feature/settings/rpc.ts` also imports `@opencode/plugin/rpc`, because the settings RPC definition is built with `Rpc.define` and both apps supply that package. A primitive needs no `Layer`. It may read the clock (`budget` in `workflow/review/window.ts`, `budgetLine` in `feature/agents/agent.ts`), but it never yields a service someone must provide. That is why `platform/hash.ts`, which needs `Digest`, is not a primitive. Most primitives are pure; `feature/settings/configure-client.ts` is the exception. It imports only `effect` and settings primitives, so the GUI may load it, but it runs the configure flow at the host's Promise boundary (`Effect.runPromiseExit` in `configureFromHost`).
- **Entries.** An entry re-exports selected names: only those something outside the slice imports. `export *` and namespace re-exports are rejected. Slices do not share a uniform `register()`. Each exposes registrations named for what they register, with whatever parameters it needs (see [Ports point up](#ports-point-up)).
- **Internal modules** (`seal/capture.ts`, `feature/dispatch/events.ts`, `workflow/review/watchdog.ts`, …) are imported only from inside their own slice.
- **Host types** (`@opencode/*`) appear in entries and internal modules of several slices: `platform/`, `seal/sessions.ts`, the agents' and dispatch's hooks, the ship runner. They never reach a primitive.
- **Tests** sit outside the bands. They may import any module directly, including a slice's internal modules.

## Dependency bands

```mermaid
flowchart TB
    root["index.ts<br/>composition root"]
    pkg["tui.ts · gui.ts · rpc.ts<br/>package entries"]

    subgraph workflow["workflow/"]
        ship["ship<br/>its own aggregate"]
        review["review<br/>window · custody · seal · refresh · watchdog"]
    end

    subgraph feature["feature/ (siblings: no imports between them)"]
        agents["agents<br/>knowledge level · access"]
        dispatch["dispatch<br/>runs · seats · wait"]
        ledger["ledger<br/>Dossier"]
        report["report<br/>gates · Directive"]
        settings["settings<br/>directorate.json · RPC"]
    end

    seal["seal<br/>Containment · Review aggregate root · the door"]

    subgraph seams["Seams"]
        records["records<br/>repository · locks · retention · export"]
        platform["platform<br/>Git · Worktree · Host · tool adapter"]
    end

    prims[("Primitive modules<br/>effect-only · no Layer")]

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

The bands, lowest first: `platform`, `records`, `seal`, the five features (one band), `workflow/review`, `workflow/ship` (`SLICE_BANDS` in `test/architecture-graph.ts`).

Rules:

- **Imports point down.** An entry or internal module may import its own slice, any primitive, and the entry of any slice in a lower band. A primitive imports only primitives, in any slice.
- **Features are siblings.** A feature never imports another feature's entry. Features share through primitives and the seal aggregate; only workflows compose features. `workflow/ship` is one band above `workflow/review` and imports its entry.
- **No value-import cycles.** `seal/record.ts` imports the field-group modules of its owners (`workflow/review/window.ts`, `feature/dispatch/lifecycle.ts`, …), so those modules take `Seal` by `import type` only. Type-only cycles are fine because they are erased. The modules that need `Seal` as a value (`records/repository.ts` for `SealJson`, `seal/door.ts` for the door's revision schemas, `feature/report/filing.ts`, `feature/report/render.ts`, `workflow/review/lifecycle.ts`, `workflow/ship/step.ts`) import it and are imported by nothing `seal/record.ts` needs. A class used before its module initializes breaks plugin load.
- **Package entries stay at `src/`.** `index.ts`, `tui.ts`, `gui.ts`, and `rpc.ts` are the only root modules besides `exclusions.ts`. `index.ts` imports only slice entries and primitives. `tui.ts` and `gui.ts` import only primitives and `rpc.ts`. `rpc.ts` imports only primitives.

### Ports point up

When a lower slice needs something from a higher one, or a feature needs something from a sibling, the lower side declares what it needs and `index.ts` wires in the implementation. A capability with no registration state is a `Context.Service` provided in a `Layer`. A callback into closure state built at registration is a registration parameter. These are all the wires `index.ts` makes:

| What | Declared by | Supplied by | How |
| --- | --- | --- | --- |
| `ActiveSeal` (a session's active seal and directory; `quiesced`, a review held still for a copy; `claimed`, whether a review has a live writer) | `records/` | `seal/` (`sealLayer`, from `Sessions`) | service port |
| `filed`: forget a reported seal's frozen settings line | `registerReport` (`feature/report`) | `settingsLines().forget` (`feature/settings`) | registration parameter |
| `recovered`: tell a recovered review's caller its Directive | `registerReport` (`feature/report`) | `notifyRecoveredReview` (`workflow/review`) | registration parameter |
| `autoReport`: file a Directive without the Liaison (abandon, deadline) | `reviewTools` and `watchdog` (`workflow/review`) | `registerReport(…).autoReport` (`feature/report`) | registration parameter |
| `sealed`: hand each new seal to the ship loop, which may own it | `reviewTools` (`workflow/review`) | `registerShip().sealed` (`workflow/ship`) | registration parameter |
| `recoverShips`: recover stalled ships on each watchdog sweep | `watchdog` (`workflow/review`) | `registerShip().recoverShips` (`workflow/ship`) | registration parameter |
| `before`: a session-event listener ahead of dispatch's own handler | `registerDispatch` (`feature/dispatch`) | `registerShip().sessionEvent` (`workflow/ship`) | registration parameter |
| `settingsLine`: push the Liaison's `[directorate settings]` line | `sessionPrefix` (`workflow/review`) | `settingsLines().push` (`feature/settings`) | registration parameter |

`index.ts` also owns the two host transforms every slice contributes to: the command transform (`/directorate-export`, `/directorate-review`, `/directorate-ship`) and the tool transform. The tool transform registers every slice's tools in one fixed order, which is part of the prompt prefix. It holds no tool bodies, hooks, or review policy.

Not every cross-slice call is a port. `workflow/ship` calls review's `shipStamp` and `interruptedReview` through review's entry, which is one band down.

## The slices

### `seal/`: Containment

The Review aggregate root: what is under review, frozen, and who has read which part of it.

- **Owns:** `Seal` (the composed record), the `Containment` field group, and the root invariants; `Target`, `FileEntry`, `Region`, `Anchor`, `Side`; coverage marks and `Disposition`; capture (target ends, diff, snapshot, regions, fingerprints, drift check, and `Changes`: what differs since a seal, from `changesSinceSeal` and `changedBetween`); sealed content (quote and evidence checks, installed dependencies, and `linesOf`, which every line split of a file reuses); paged views; `RepoPath`, `RepoScope`, `LineRef`; `SealIdSchema` (`seal-id.ts`), the branded id every stored seal reference uses; `Sessions` (session ↔ seal bindings, the door, and its writers); `openReview`. Provides `ActiveSeal`.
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
- **Tools and hooks:** `directorate_wait`, which follows the review through `Sessions.observe` until a run it waited on ends, the budget phase moves on, or the review is reported; subagent `execute.before` (assigns the next open seat) and `execute.after`; the **one** ordered session-event consumer, which hands each event to the ship loop's listener first and then applies it to the runs with `applySessionEvent` before reading the next (`session.created` is always handled before a child's terminal events; `SessionEventTypeSchema` names the events it reads); settling runs after a reload (`settleChildren`).
- **Launches in flight:** which seal and Liaison session each subagent call was launched for, so a child that appears after its review was reported is stopped rather than adopted. The subagent return hook takes and removes the launch origin in one operation. The review owns the launches through the `Sessions` port (`launch`, `launchesBy`, `takeOrigin`, `lingering`); dispatch keeps no registry of its own.
- **Field group:** Dispatches (stored as `children`).

**Agents or dispatch?** If it is true of every Auditor, it belongs in `agents/`. If it is true of _this_ Auditor in _this_ review, it belongs in `dispatch/`. The `directorate_seat` agent is knowledge; a seat assignment (one model on one panel position) is operational.

### `feature/ledger/`: Dossier

Findings and their verification.

- **Owns:** the `Entry` entity and its branded id `EntryId` (`F` and its 1-based filing number, found in text by `entryIdsIn`); `Verdict`, `Note`, and `Carried` value objects; `Ledger`, the `ledger.json` root, and its codec `LedgerJson`; `Severity`, `KindSchema`, `Lens`, entry statuses; decision authority as a specification over `Agent` (only the Liaison and Compliance decide; the Liaison decides open minor entries other sessions raised, never affirming the Liaison's own; no session confirms or resolves its own entry; only carried findings resolve, and only Compliance decides a carried verified finding); `reopen` on refresh, carrying entries into a re-check, and reopening duplicates of a refuted or resolved entry.
- **Shape:** every status carries the same fields, so `Entry` is one branded class with a `status` field rather than a union. Changes are named transitions (`Ledger.filed`, `Ledger.noted`, `Ledger.withEntries`, `Entry.decided`, `Entry.carriedAs`, `decide`, `reopen`) that rebuild through the constructors. An entry's `lens` is a `Lens`; actors' agent names stay strings, because any agent's tool call has an `Actor`.
- **Tools:** `directorate_ledger_add`, `directorate_ledger_verdict`, `directorate_ledger_list`, `directorate_note`.

### `feature/report/`: the Directive

The protocol gates and the Directive they let through.

- **Owns:** `Gates`, `Directive`, and the `Protocol` field group; the Directive's status and reasons (`assess`); the five protocol gates as specifications (Coverage, Seats, Active Personnel, Containment Drift, Unverified Dossier); rendering and filing (`finalize`); automatic reporting for abandoned or expired reviews (`autoReport`); the `report.md` artifact.
- **Tools:** `directorate_report`.
- **Field group:** Protocol & Directive.

### `feature/settings/`: Settings and Configure

`directorate.json` and the dialogs that edit it.

- **Owns:** the settings file schema (`SettingsSchema`, `SettingsJson`), scope (global or project), merge and precedence, the describe line; the configure dialog flow and its host adapter (GUI-safe primitives); the settings RPC definition (`DirectorateRpc`); `SettingsStore`.
- **Tools and hooks:** `directorate_configure`; the settings RPC handlers (`configureRpc`); the `[directorate settings]` system line on each Liaison request, frozen per active seal so mid-review edits never change the prompt prefix (`settingsLines`). `/directorate-configure` runs in `tui.ts` and `gui.ts`.
- **Resolves, never defines, defaults:** a request, then the project file, then the global file, then the owner's default (minutes from `review`, seats from `dispatch`, scope and mode from `review`).

### `workflow/review/`: the review lifecycle

Opening, timing, holding, refreshing, and closing a review.

- **Owns:** `Window` and `Phase` (the budget clock: normal, then drain in the last 20% or 6 minutes if longer but never more than half, then locked at the deadline; per-mode minutes; the 1.5× panel factor; the takeover restart at half the budget, at least 5 minutes; a re-check's default of half its mode's minutes, at least 10; each phase's header and its name in refusals); `Custody` and its `Recovery` wake; `ReviewRequest`, `Mode`, `ReviewScope`, and the scope → target-kind table; create, refresh, and re-check (`createSeal`, `refreshSeal`, `recheckSeal`); the per-session start lock; resume, takeover, and abandon; the watchdog sweep and recovery wake; the Ship link stamp (`shipStamp`) and `ShipIdSchema` (`ship-link.ts`), the ship's branded UUID.
- **Tools, commands, and hooks:** `directorate_seal`, `directorate_refresh`, `/directorate-review`; the session prefix hook (`sessionPrefix`).
- **Field groups:** Window, Custody, and the Ship link on the ship's behalf (see [`workflow/ship/`](#workflowship-the-ship-loop)).

The budget belongs to the review, not to agents: its length varies per review (mode, panel, settings, takeover). What varies per agent is how it behaves in each phase, and that lives on `Agent`.

### `workflow/ship/`: the ship loop

Review, fix, and re-check until the Directive is clean or the loop pauses.

- **Owns:** `ShipState`, with a stored `status` (`waiting`, `active`, `paused`, `complete`) and named transitions in `state.ts` that the Ship actor composes instead of choosing fields itself; the step it records as a typed union (`ReviewStep`, `FixStep`, `RecheckStep`, `FinishStep`, `ResumeStep`) stored as text, where unrecognized text fails to decode; one live Ship actor per ship session, claimed process-wide as `ship:<sessionID>`; the next-step policy and its decisions (`Proceed`, `Pause`, `Conclude`), read from the saved Directive and never from the model's reply; the 6-review and 30-round limits; the kickoff text.
- **Commands and hooks:** `/directorate-ship`; its own `context` and `experimental.idle` session hooks; a session-event listener that dispatch's one ordered consumer calls before its own handler, which returns once the ship has handled the event; adoption of this location's running ships when the activation starts; each running ship's own reconciliation every 31 seconds, and on each watchdog sweep, from the host's record.
- **Storage:** `ship:<sessionID>` in OpenCode plugin storage. Ship is its own aggregate.

The Ship Office (`office.ts`) fronts one `EffectActor` per ship session (`actor.ts`) through the activation's Mailroom: commands, host events, new seals, the idle hook, and recovery each ask it and wait for its answer, and another activation that needs the ship takes it over through `Claims`, rehydrating it from storage. The actor's `live` state runs three regions. `progress` serves one job at a time: it reads the stored ship, gathers the host's evidence in named states (`inquiring`, `classifying`, `checkpointing`, `reconciling`, `confirming`, `attributing`, `proving`, `blocking`, `deciding`), and adopts only what its effects (`logic.ts`) wrote (`committing`, `attaching`, `submitting`, `dropping`). `context` answers the model-request hook whenever it is asked, even while `progress` is submitting, so a host that assembles a request from inside an admission never waits on it; a render only marks the plan rendered, and while an admission is in flight it changes nothing else. `watch` marks a running ship due for reconciliation. The pure policy those states compose (what a settled input, a reconciliation, or a submission means for the stored ship) is in `handoff.ts`. OpenCode's history settles what a missed callback left: a live terminal callback and a reconciliation both ask it whether the ship's input was promoted and how every turn since it ended, so a missed delivery, success, or failure is made up for the same way live and after a reload (a reconciliation leaves a turn that settled in the last 10 seconds to this instance's own callbacks), and a command first checks whether an input the ship still names as queued was delivered unseen. A submission writes its intent, sends, and writes what the send left in one uninterruptible effect: one that fails before the host is called names no input; one that fails after the host accepted it keeps waiting on that input; only one that fails while the host admitted it (or whose automatic admission takes longer than 20 seconds) pauses on an input that may be queued, which Ship never re-sends. What the host's records prove about the ship's inputs (Ship's mark, completion notices, provenance, compaction, and why recovery waits or stops) is pure and lives in `evidence.ts`; the command's parsing, its errors, and the status text in `command.ts`; reading and writing the stored record in `storage.ts`.

**The Ship link.** A seal's `ship` field names the ship that owns the review. Ship never writes the seal. When ship attaches a new seal, it calls review's `shipStamp` (`workflow/review/lifecycle.ts`, exported from the review entry) with its id. `shipStamp` performs the write through the door with the `ShipLink` writer and the `shipped` transition (`workflow/review/ship-link.ts`).

### `records/`: Records

Where review records live, how long they stay, and how they leave.

- **Owns:** the review-record repository `Records` (`seal.json`, `ledger.json`, `report.md`, patches, snapshots), typed with codecs from the owners' primitives; `StateRoot`; the cross-process lock (`mutationLocks`: a holder record, reclaimed when its process is gone or it is stale) behind `mutation.lock`, the ship locks, and `SettingsStore`'s `directorate.json.lock`; atomic writes, and the ledger-and-seal pair commit through `commit.json`; 31-day retention, which checks the canonical files and pair journal under the mutation lock before deleting a review; listing, with `Records.find` for a seal that may be missing or damaged (it reads as none) where `load` would fail; the unredacted export ZIP of the committed generations, its manifest, and transcript collection; the `ActiveSeal` port.
- **Tools and commands:** `directorate_export`, `directorate_export_list`, `/directorate-export`.

### `platform/`: seams and the OpenCode adapter

Process and host capabilities with no review policy.

- **Owns:** `Git` (and the command runner, with `Git.rootOption` telling a directory outside any repository from a failing git), `Worktree`, `Host`, `ProcessIdentity`, and `nodeLayer`; host-record readers (`activity`, `turns`, `locationKey`, `createdAt`, `foreign`); the in-process keyed lock (`keyedLock`, `keyedLockUnsafe`: one permit per key, dropped when its last holder or waiter leaves) behind review's per-session start lock and ship's per-session lock; the process-wide `Claims` table (one live writer per `review:<sealId>`, `ship:<sessionId>`, and `binding:<sessionId>` across every activation and module copy, with epoch fencing and session hints, kept on `globalThis` as strings and thunks only); the `Mailroom` (one per activation: an Office of Pumps per actor family, each Pump an `EffectActor` in its own Scope under its claim, served FIFO through typed `ask` over reply Channels, with `tell`, `peek`, `observe`, dead-letter telemetry, and fenced, drained, 30-second-capped close); the tool and hook adapter (`adapter`, `DefineTool`, the `ToolCatalog`, `actor`, which decodes a tool call's agent and session into an `Actor`) and mapping slice errors to the text the model sees; `recover` and `ignore`; UTF-8 and SHA-256 helpers; stored-schema helpers (`Time`, `Count`, `sortedFields`); the host's ids mirrored as primitives (`SessionIdSchema`, `MessageIdSchema`, `CallIdSchema` in `host-id.ts`), whose types are the host's `Session.ID`, `SessionMessage.ID`, and `Tool.CallID`, so host records flow in without conversion and every other string becomes one by decoding.
- **Not the only place host types are read.** Other slices read host events and session records in their own entries and internal modules. What `platform/` guarantees is narrower: tool calls reach slices as an `Actor`, and host types never reach a primitive.

### `exclusions.ts`: withholding

A shared kernel: secret-like paths, dependency directories, and scope matching. Every slice that shows or captures files uses it; changing it changes all of them.

## Ownership

### One aggregate, one door

A review is one aggregate: the `Seal` root plus its `Ledger`, guarded by one `mutation.lock`. Every write to a review goes through `Sessions` in `seal/sessions.ts`:

```ts
// seal/sessions.ts (shape)
mutate(sealId, writer, transition) =>
  records.withLock(sealId, () => {
    const seal = load(sealId); // a ToolCall's session is bound to the seal on the way, if it participates
    const admitted = admit(seal, writer); // AdmissionSchema: write, read (run, save nothing), or skip (do not run)
    if (skips(admitted)) return;
    const revision = transition({ seal, ledger, checkpoint }); // ledger loads only if the transition asks
    if (writes(admitted)) persist(revision); // only the parts the revision returns; a ledger with its seal commits as one pair
    return revision.out;
  });
read(sealId, toolCall, body); // under the lock, the same guards as a ToolCall; writes nothing
openReview(id, attempt); // a review that does not exist yet: its first seal and ledger, written together
```

**Writers.** The writer says who writes, and so which guards apply. The union is:

| Writer | Who | On an open seal | On a reported seal |
| --- | --- | --- | --- |
| `ToolCall` | a tool call by an `Actor` | guards below | refused (`SealReported`), or with `reported: "shown"`, run and nothing saved |
| `BackgroundWrite` | session events, subagent hooks, run recovery, and filing without the Liaison (abandon or deadline) | written | left alone silently |
| `RecoveryWake` | the watchdog waking a stalled Liaison (uninterruptible once loaded) | written | left alone silently |
| `ShipLink` | `shipStamp` stamping the ship's id | written | written |
| `Takeover` | `directorate_seal resume`; binds the new owner only after the transition | written | run and nothing saved; the transition refuses it itself |

A `ToolCall` carries three options, each with a default. The door reads them through `ToolCall`'s getters `ownerOnly`, `catalogChecked`, and `showsReported`:

- `callers`: `"participants"` (default) or `"owner"`. An owner-only tool needs the session that sealed (`NotOwner`).
- `lockdown`: `"catalog"` (default) or `"exempt"`. Once the budget locks, a catalog-checked call runs only if the `ToolCatalog` says the caller's agent keeps the tool (`Lockdown`). The door checks this under the seal's lock, because a model step that began before the deadline still offers tools the prefix strips at lockdown.
- `reported`: `"refused"` (default) or `"shown"`.

**Transitions.** A transition receives the review: the seal as loaded, its ledger (an Effect, loaded only if asked for), and `checkpoint`. It returns a `Revision`: `out` plus what it changed, either `RevisedSchema` (an optional `seal` and `ledger`) or, when the Directive is filed, `FiledSchema` (a `seal` plus a `report`). Only the parts returned are saved: the report with its reported seal, the seal and ledger together, or either alone. A transition that returns neither writes nothing. `checkpoint(next)` saves `next` before the transition goes on to cause an outside effect; the recovery wake uses it to save its intent before sending the wake. The door still saves the final result.

**Who reaches the seal without the door.** `directorate_read`, `directorate_ls`, `directorate_grep`, `directorate_history`, and `directorate_ledger_list` resolve the seal with `Sessions.sealFor`, without the lock or the door's guards, because they write nothing. At lockdown they are withheld from callers by tool stripping in the session prefix, not refused by the door.

**Field-group ownership.** Each field group is rebuilt only through its owner's transition functions, and those call `Seal`'s `with<Group>` methods. A caller's transition may _compose_ another owner's transition: dispatch's event handler calls review's `halted` when the user interrupts the Liaison; report's auto-report calls review's `abandoned`; refresh composes seal's `repinned` and `carryMarks`, report's `driftCleared`, and ledger's `reopen`. A caller never rebuilds another owner's group itself. `Seal.make` and `new Seal` appear only in `seal/record.ts`.

Nothing lints or tests ownership. It holds by convention and review.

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
| Containment | `seal` | `id` `repo` `target` `baseSha` `baseTip` `headSha` `postImage` `fingerprint` `sigs` `files` `deleted` `regions` (geometry) `gen` `refreshes` `description` `mode` `lensesOff` `panel` `question` `recheckOf` | `Seal.open` (`seal/record.ts`); `capture` and `repinned` (`seal/capture.ts`); called by review's `createSeal`, `refreshSeal`, and `recheckSeal` |
| Coverage marks | `seal` | `regions[].readBy` `ownerRead` `offsets` `disposition` `note` | `markShown`, `dispose`, `carryMarks` (`seal/coverage.ts`); `carryMarks` on refresh and re-check |
| Window | `workflow/review` | `createdAt` `deadline` `budgetMinutes` | `Seal.open` with `Window.open` at sealing; `restarted` (`workflow/review/window.ts`) with `Window.takeover` or a named budget on resume |
| Custody | `workflow/review` | `owner` `ownerSession` `previousOwnerSessions` `resumedAt` `halted` `abandoned` `host` `pid` `recovery` | `started` (through `Seal.open`), `resumedBy`, `halted`, `abandoned`, `waking`, `woken` (`workflow/review/custody.ts`) |
| Dispatches | `feature/dispatch` | `children` | `launched`, `claimed`, `enqueued`, `inboxSettled`, `finished`, `resumed`, `returned`, and `reconciled` (`feature/dispatch/settlement.ts`): each rebuilds one settlement machine from the stored run and applies one pure step; `reconciled` settles runs from host records after a reload. `feature/dispatch/lifecycle.ts` keeps the `Dispatch` record, its predicates, and its builders |
| Protocol & Directive | `feature/report` | `gates` `directive` `reportedAt` `autoReported` `freshnessUnverified` `staleFiles` | `pushedBack`, `freshnessChecked`, `directiveFiled`, `driftCleared` (`feature/report/directive.ts`); refresh composes `driftCleared` |
| Ship link | `workflow/review`, for `workflow/ship` | `ship` | `shipped` (`workflow/review/ship-link.ts`), from `shipStamp` (`ShipLink` writer), with the id the ship hands it |

### Artifacts

| Artifact | Schema owner | Persisted by |
| --- | --- | --- |
| `seal.json` | `seal` | `records` |
| `ledger.json` | `feature/ledger` | `records`, under the seal's lock |
| `diff.patch`, `diff.g<N>.patch`, `snapshot/`, `snapshot.g<N>/` | `seal` | `records` |
| `report.md` | `feature/report` | `records`, once |
| `commit.json`: a ledger and seal pair until both files are replaced; reads prefer it, the next lock holder finishes it | `records` | `records`, under the seal's lock |
| `mutation.lock`, directory layout, 31-day retention | `records` | `records` |
| `exports/*.zip` | `records` | `records`; never pruned with the seal |
| `ship:<sessionID>` | `workflow/ship` | `workflow/ship`, in plugin storage |
| `directorate.json` | `feature/settings` | `feature/settings`, under records' lock (`directorate.json.lock`) |

### Names, copy, defaults, and errors

- **Names.** Agent ids live on `Agent`. Tool names live with the tool that registers them, once: the adapter hands each tool body the name it registered under, and the body builds its `ToolCall` from it. Neither is ever renamed: both are stored and host-facing.
- **Copy.** Phase headers (`DIRECTORATE // WINDOW`, `EVACUATION`, `LOCKDOWN`) and each phase's name in refusals live with `Phase` in `workflow/review/window.ts`; each agent's per-phase orders live on its `Agent`; each tool's description and gate text live with their slice.
- **Defaults.** Owners publish defaults: minutes per mode and the panel factor (`DEFAULT_BUDGET`, `PANEL_BUDGET_FACTOR`) and the default mode and scope (`DEFAULT_MODE`, `DEFAULT_REVIEW_SCOPE`) in `review`, the default seats (`DEFAULT_PANEL`) in `dispatch`. Settings only resolves precedence.
- **Errors.** Each slice defines branded `Schema.TaggedError`s for its expected failures, each with the `message` the model reads. The tool adapter in `platform/` maps them to tool output; there is no shared `ReviewError`.

## Tools, hooks, and commands

Each tool declares the agents that keep it once the budget locks (`lockdown` on `DefineTool`; none by default). The `ToolCatalog` collects those declarations at registration. The door's lockdown check and the lockdown tool stripping in `agents/` both read it. A tool declared `harness: false` is not part of the review harness, so agents outside The Directorate keep it.

| Tool | Slice | Reaches the seal through | Kept at lockdown by (`lockdown`) |
| --- | --- | --- | --- |
| `directorate_seal` | `workflow/review` | `openReview` (new review, re-check); `mutate` as `Takeover` (resume); `autoReport` (abandon) | none |
| `directorate_refresh` | `workflow/review` | `mutate`, owner-only | none |
| `directorate_diff` | `seal` | `mutate`, `reported: "shown"` | none |
| `directorate_coverage` | `seal` | `mutate`, owner-only | none |
| `directorate_read`, `directorate_ls`, `directorate_grep`, `directorate_history` | `seal` | `sealFor`: no lock, no guards | none |
| `directorate_ledger_add` | `feature/ledger` | `mutate` | Auditor, Seat |
| `directorate_ledger_verdict` | `feature/ledger` | `mutate` | Compliance |
| `directorate_ledger_list` | `feature/ledger` | `sealFor`: no lock, no guards | Liaison, Compliance |
| `directorate_note` | `feature/ledger` | `mutate` | Liaison, Auditor, Seat |
| `directorate_report` | `feature/report` | `mutate`, owner-only, `reported: "shown"`, **lockdown-exempt** | Liaison |
| `directorate_wait` | `feature/dispatch` | `read`, owner-only, **lockdown-exempt** | none |
| `directorate_configure` | `feature/settings` | no seal (`harness: false`) | none |
| `directorate_export`, `directorate_export_list` | `records` | `ActiveSeal` and `Records`, no door (`harness: false`) | none |

`directorate_report` and `directorate_wait` are exempt from the door's lockdown check, because they must keep working once the budget locks: filing, and waiting on runs. `directorate_wait` declares no agent, so the session prefix still strips it at lockdown; the exemption lets a call from a step that began before the deadline finish.

| Hook or command | Slice |
| --- | --- |
| `permission.evaluate` | `feature/agents` |
| Session prefix hook, one per request kind (`context`, `compaction`, `generate`), so one seal load and one pass | `workflow/review` (`sessionPrefix`), composing the next three rows in this order |
| 1. Harness withholding: an agent outside The Directorate loses the review-harness tools, and the hook stops there | `feature/agents` (`withholdHarness`) |
| 2. The Liaison's `[directorate settings]` line | `feature/settings` (`settingsLines().push`) |
| 3. Once the active seal's budget locks: the lockdown notice and tool stripping | `feature/agents` (`lockdown`) |
| Subagent `execute.before` / `execute.after`, the ordered session-event consumer | `feature/dispatch` |
| Watchdog sweep, recovery wake | `workflow/review` |
| `/directorate-review` | `workflow/review` |
| `/directorate-ship`, its `context` and `experimental.idle` hooks, its session-event listener | `workflow/ship` |
| `/directorate-export` | `records` |
| `/directorate-configure` | `tui.ts`, `gui.ts` via `feature/settings` |

Ship's own `context` hook is registered before the session prefix hook, so it runs first.

## Modeling

The mechanics are in [`src/AGENTS.md`](src/AGENTS.md). The architectural choices:

- **Value objects** are immutable, compared by value, and rebuilt on change: `Agent`, `Window`, `Target`, `Seat`, `Verdict`, `Note`. They are branded `Schema.Class`es.
- **Entities** have identity and a lifecycle: `Seal`, `Region`, `Dispatch`, `Entry`, ship state.
- **One class when the shape does not change.** `Dispatch`, `ShipState`, and `Entry` each carry the same fields across their lifecycle and store `status` directly. Named transitions decide when and how those fields change.
- **Use a tagged union when the shape varies.** Ship's step variants track different data. `StepFromStored` still reads and writes the existing text format.
- **Stored field groups and codecs are named for the stored shape.** `Containment`, `Custody`, `StoredWindow`, and `Protocol` are non-class schemas without the `Schema` suffix: each is a fixed piece of a stored contract, not a domain type.
- **Specifications** are named pure predicates on primitives: the protocol gates, decision authority, and access policy. Test them without services.
- **Application services stay inside the aggregate.** Refresh reopens ledger entries, carries coverage marks, and clears drift in one transition under one lock. It does not publish events to do it.
- **Events cross aggregates.** Ship reacts to host events and to the review's saved Directive; it never takes the seal's lock itself.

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
| Aggregate and consistency boundary | the Review: `Seal` + `Ledger`, one `mutation.lock`, one door |
| Repository | `records/` (`Records`) |
| Port | `ActiveSeal`, declared by `records/`, provided by `seal/`; registration parameters wired by `index.ts` |
| Adapter to the host | `platform/`'s tool and hook adapter (`actor`, `ToolCatalog`, error mapping); host types never reach a primitive |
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
  - the [Layout](#layout) block lists exactly the modules under `src/`, and its `*` marks equal `PRIMITIVE_MODULES`.
- **`test/contracts.test.ts`** checks the stored contracts. Fixtures under `test/stored/` for `seal.json`, `ledger.json`, `directorate.json`, and each ship state round-trip byte for byte. Hand-edited `directorate.json` fixtures re-encode to their normalized `*.expected.json` goldens. The first fixture of each contract sets every encoded field, and the fixtures together cover every shape-changing union member. A `Seal` whose Window breaks `windowCheck` fails to decode, so the check survives composition.
- **`test/surface.test.ts`** checks the host-facing surface against `test/stored/surface.json`: tools in order with their input JSON Schemas, commands, agents, skills, RPC, hooks, and event subscriptions.

Lint guards three modeling rules of [`src/AGENTS.md`](src/AGENTS.md) for everything under `src/`. The rules live in `tools/oxlint/directorate/` at the repository root and are enabled in the root `oxlint.config.ts`:

- **`directorate/no-name-comparison`**: a name is never compared raw (`x === "name"`, `case "name":`, `["a", "b"].includes(x)`); plain text such as `""` or `".."` may be.
- **`directorate/no-handwritten-object-type`**: no object type literals or interfaces, except the class brand, a generic slot, and a pure function bag.
- **`directorate/no-agent-id-in-string`**: an agent id is spelled only in `feature/agents/agent.ts`; the config reads the ids from `AgentIdSchema`.

What is **not** mechanically checked:

- Field-group ownership: which transition may call which `with<Group>` method, and that every write goes through the door.
- Primitive purity beyond imports: a primitive could still run an Effect or hold module state.

## Where new code goes

- **A new tool:** in the slice that owns what it changes, registered from that slice's tool registration and added to the tool list in `index.ts` (its position is part of the prompt prefix). Declare its `lockdown` agents. Write through `Sessions.mutate` with a `ToolCall`, and update `test/stored/surface.json`.
- **A new stored field on the seal:** in the owning field group (`Containment` in `seal/record.ts`, under `Pins` if the review sets it at sealing or `Captured` if capture writes it; `StoredWindow`, `Custody`, `Protocol`, or the `Dispatch` record), optional, or with a decoding default (`Schema.withDecodingDefaultKey`) so seals already written decode. Change it only through that owner's transitions and its `with<Group>` method, and add it to `test/stored/seal.json` (the first fixture of each contract must set every encoded field).
- **A new host hook:** in the slice that owns the behavior, registered from its entry. If it needs a higher slice or a sibling, take a registration parameter and wire it in `index.ts`. Work on the session prefix goes into `sessionPrefix`'s order, not a new prefix hook. Update `test/stored/surface.json`.
- **A new setting:** in `SettingsSchema` (`feature/settings/file.ts`, a GUI-safe primitive). The owning slice publishes its default; settings only resolves precedence. Add fixtures under `test/stored/`.
- **A new agent rule:** on `Agent` in `feature/agents/agent.ts`, as data (`orders`, `dispatches`, `launchableIn`) or a method, with permission checks in `feature/agents/access.ts`. Never keep a name-keyed table beside it.
