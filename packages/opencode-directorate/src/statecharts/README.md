# Directorate statecharts

Open [the standalone walkthrough](./index.html) in a browser. All 36 charts are visible offline without JavaScript. With JavaScript enabled, use the keyboard-accessible zoom controls to switch to actual size and pan wide diagrams. Each chart links to its `.mmd` source and cites source and test files in the checkout. These are source estimates, not formal model-check results.

Each ranked `.mmd` file is the source of truth for its diagram and notes. To regenerate the HTML from this directory, with the installed Stately and Explain Domain skills:

```sh
python3 build.py \
  "$HOME/.agents/skills/stately/scripts/stately-check" \
  "$HOME/.config/opencode/skills/explain-domain"
```

Add `--check` after the two paths to render and format in a temporary directory and compare the result byte-for-byte against `index.html`. This is the mode used by `bun run ci`.

The build uses Stately's pinned Pele renderer and Explain Domain's `figures.py` kit inliner. It checks every citation (below) before it renders anything, and that each SVG contains the expected number of transitions. It does not verify that citations support the claims, run the plugin or tests, or check the statechart rules. Render an individual SVG with `stately-check render <chart.mmd>` if needed.

## Citations

Each chart's `%% Source:` line cites source files (relative to `src/`) and its `%% Tests:` line test files (relative to `test/`), separated by spaces. Every citation names a line range and an anchor:

```text
workflow/review/actor.ts#L706-L772@"window: {"
records/lease.ts#L198-L285@holdingMachine
review-actor.test.ts#L181-L226@"the budget clock files an overdue review once"
```

The anchor is text that must occur inside the cited lines: a symbol or state key for source, a distinctive fragment of the `test("…")` title for a test. Quote it when it holds spaces; it cannot hold a double quote. Choose it by reading the cited code, so that it names what the chart claims. A citation without an anchor, a range outside its file, or an anchor not inside its range fails both `build.py` and `test/statecharts-citations.test.ts` (part of `bun run check`, no Python needed), and the failure says the line the anchor is on now, so a refactor that moves cited code cannot leave a chart pointing at something else. The check proves the anchor is still inside the range, not that the range still ends where the cited code does: when code moves, re-pin both ends. The rendered page shows the range only (`actor.ts:706–772`), linked to `path#L706-L772`.

## Charts and the live machines

The plugin runs on four long-lived `@xstate/effect` actors ([ARCHITECTURE.md](../../ARCHITECTURE.md#one-server-many-activations)), fronted by the Mailroom's own two small machines (a Pump per aggregate key, and the activation), beside two more: the process's holding of the server lease, and an observer per `Sessions.observe` stream. Eight charts draw one machine whole, and every `createMachine` in `src/` is one of those eight or the Dispatch settlement machine, rebuilt per step and drawn with its evidence in chart 04; a chart that draws one region or path of an actor names its states as the machine's `createMachine` config does (`open.work.idle`, `resting.paused.pending`). `test/statecharts-conformance.test.ts` walks each of the eight machines with `xstate/graph` and fails unless its whole chart names exactly its states, so a whole chart draws every state, grouping none; it also fails if `src/` defines a machine it does not know. The others draw plain Effect code, pure transitions, or projections the actors invoke. Ranks are stable: a chart whose mechanism was replaced keeps its number and file name and takes a new title.

| Chart | Draws | Kind |
| --- | --- | --- |
| 01 Ship progress: submission and turn attribution | Ship's `live.progress` region | live machine, one region |
| 02 Single-server lease | `ServerLease` (`records/lease.ts`), over the holding machine (chart 35); replaces the cross-process mutation lock | plain Effect |
| 03 Seal and ledger journal | `Records` pair commit | plain Effect |
| 04 Dispatch launch, linking, and settlement | `settlement.ts`, rebuilt per step inside the Review actor's door, with its evidence and the launch registry | pure machine, in part |
| 05 Directive filing and its epilogue | Review's `open.work` filing paths and `closing` | live machine, one path |
| 06 Binding: custody changes and replacement | the Binding actor | live machine, whole |
| 07 Review unattended work: watch, deadline filing, and recovery wake | Review's `open.work` and `open.watch`; replaces the watchdog | live machine, two regions |
| 08 Session-to-seal routing | `Sessions.active`, over the Claims hints and the markers Binding writes | plain Effect |
| 09 Record retention | `Records.gc`, skipping reviews with a live writer | plain Effect |
| 10 Capture generation publication | capture, run in Review's `capturing` or `transacting` | plain Effect |
| 11 Ship-to-review attachment | Ship's `progress.attaching` | live machine, one path |
| 12 Ship child notices and parent wake | Ship's `resting.driving.active` | live machine, one region |
| 13 The Station's session-event tap | Station's `active.tap` | live machine, one region |
| 14 Ship progress and stop limits | `decideShip`, invoked in Ship's `progress.deciding` | pure policy |
| 15 Scoped settings replacement and reset | `SettingsStore`, permit per canonical path | plain Effect |
| 16 Settings wizard | the configure flow (`gui.ts`, `tui.ts`: no `xstate`) | plain Effect |
| 17 Panel seat allocation and coverage | seat status | projection |
| 18 Ledger adjudication, duplicates, and carry | `Entry` and `Ledger` transitions | pure transitions |
| 19 Region receipts and Liaison disposition | coverage transitions | pure transitions |
| 20 Prompt settings freeze | Review's `open.settings` | live machine, one region |
| 21 The Liaison's wait tool | `directorate_wait` over `Sessions.observe` and its observer machine (chart 36); replaces the 1 s poll | plain Effect |
| 22 Host activity observation | `activity` (`platform/host-record.ts`) | plain Effect |
| 23 Auditor and Compliance handoff obligations | report gaps | projection |
| 24 Review budget clock | Review's `open.window` | live machine, one region |
| 25 ZIP export staging and publication | export, copying under `ActiveSeal.quiesced` | plain Effect |
| 26 Child-process execution and timeout | `platform/command.ts` | plain Effect |
| 27 Keyed permit and map eviction | `keyedLock` and `processLock` | plain Effect |
| 28 Station: the activation's lease, boot, tap, and drain | the Station actor | live machine, whole |
| 29 Unified-patch scanner | `seal/diff.ts` | call-local parser |
| 30 The Review actor | the Review actor | live machine, whole |
| 31 The Ship actor | the Ship actor | live machine, whole |
| 32 The Mailroom's ask and claim handover | one `ask` through a Pump, and `Claims` | live machine, one path |
| 33 The Pump: one aggregate key's live writer, claimed, served, and handed over | the Pump machine | live machine, whole |
| 34 The activation: whether it takes commands | the activation machine | live machine, whole |
| 35 The lease holding: one root's server lease, placed, held, and let go | the lease holding machine (`holdingMachine`) | live machine, whole |
| 36 The observer: following a review across its writers | the observer machine (`observerMachine`) | live machine, whole |

The bands in `build.py` group the ranks: core handoffs (01–04), review lifecycle (05–08), records and Ship (09–14), settings and evidence (15–24), resources and local state (25–29), and live machines (30–36). A new chart takes the next rank, in the band it belongs to if that band ends the list, or in a new band otherwise; keep ranks contiguous, because the build checks each file's rank against its position.
