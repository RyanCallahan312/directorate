# Directorate statecharts

Open [the standalone walkthrough](./index.html) in a browser. All 36 charts are visible offline without JavaScript. With JavaScript enabled, use the keyboard-accessible zoom controls to switch to actual size and pan wide diagrams. Each chart links to its `.mmd` source and cites source and test files in the checkout. These are source estimates, not formal model-check results.

Each ranked `.mmd` file is the source of truth for its diagram and notes. To regenerate the HTML from this directory, with the installed Stately and Explain Domain skills:

```sh
python3 build.py \
  "$HOME/.agents/skills/stately/scripts/stately-check" \
  "$HOME/.config/opencode/skills/explain-domain"
```

Add `--check` after the two paths to render and format in a temporary directory and compare the result byte-for-byte against `index.html`. This is the mode used by `bun run ci`. Use `--validate` to run the same checks without comparing or writing `index.html`.

The build uses Stately's pinned Pele renderer and Explain Domain's `figures.py` kit inliner. Use the same installations configured for CI (`DIRECTORATE_STATELY_CHECK` and `DIRECTORATE_EXPLAIN_DOMAIN` override the defaults above). It checks every citation before rendering and checks that each SVG contains the expected number of transitions. It does not verify that citations support the claims, run the plugin or tests, or check the statechart rules. Render an individual SVG with `stately-check render <chart.mmd>` if needed.

## Citations

Use one `%% Source:` line per source anchor and one `%% Tests:` line per test anchor. Repeat the field for each citation:

```text
%% Source: export const shipMachine = setup.createMachine({
%% Source: const shipHydration = (
%% Tests: "the ship's claim stays while its write is held"
```

The anchor is literal code, with no surrounding quote delimiters or file path. It must occur on exactly one line of JavaScript or TypeScript code in the entire `src/` tree (for `Source`) or `test/` tree (for `Tests`), not in a comment. Choose a distinctive line or fragment that supports the chart's claim. If a control copies a test title, include the `test(` call or choose a distinctive assertion in that test. Both `build.py` and `test/statecharts-citations.test.ts` use the same resolver. Moving code needs no citation edit; if an anchor changes, update its metadata line. Rebuild after moves or line shifts to refresh the rendered `path#L<n>` links.

## Charts and the live machines

Eight definitions run live with `createEffectActor` ([protocol](../../ARCHITECTURE.md#one-server-many-activations)). The Mailroom's Pump fronts Review, Binding, and Ship; the Station drives the activation machine. The process shares a lease holding per root, and each `ReviewObservation.observe` stream hosts its own observer.

| Machine | Definition (relative to `src/`) | Whole chart |
| --- | --- | --- |
| Binding | `workflow/review/binding/machine/machine.ts` | [06](06-review-custody.mmd) |
| Station | `platform/station/machine/machine.ts` | [28](28-plugin-activation.mmd) |
| Review | `workflow/review/machine/machine.ts` | [30](30-review-actor.mmd) |
| Ship | `workflow/ship/machine/machine.ts` | [31](31-ship-actor.mmd) |
| Pump | `platform/pump/machine/machine.ts` | [33](33-pump.mmd) |
| Activation | `platform/activation/machine/machine.ts` | [34](34-activation.mmd) |
| Lease holding | `records/lease/machine/machine.ts` | [35](35-lease-holding.mmd) |
| Observer | `workflow/review/observer/machine/machine.ts` | [36](36-review-observer.mmd) |

Dispatch's [settlement machine](../feature/dispatch/machine/machine.ts) is the only pure `createMachine`. It is rebuilt for each step and drawn with its inputs in chart 04. `test/statecharts-conformance.test.ts` walks the eight live machines with `xstate/graph`, compares state names (not edges), and rejects unlisted definitions. Draw every state in the whole chart; a partial chart uses the same state names for the path it shows, such as `live.progress.resting.paused.pending`. The other charts show Effect workflows, pure transitions, or projections. Keep a chart's number and file name when its mechanism changes.

| Chart | Draws | Kind |
| --- | --- | --- |
| 01 Ship progress: submission and turn attribution | Ship's `live.progress` region | live machine, one region |
| 02 Single-server lease | `ServerLease` (`records/lease.ts`), over the holding machine (chart 35); replaces the cross-process mutation lock | plain Effect |
| 03 Seal and ledger journal | `Records` pair commit | plain Effect |
| 04 Dispatch launch, linking, and settlement | the pure settlement machine, applied inside the Review door, with its evidence and the launch registry | pure machine, in part |
| 05 Directive filing and its epilogue | Review's `open.work` filing paths and `closing` | live machine, one path |
| 06 Binding: custody changes and replacement | the Binding actor | live machine, whole |
| 07 Review unattended work: watch, deadline filing, and recovery wake | Review's `open.work` and `open.watch`; replaces the watchdog | live machine, two regions |
| 08 Session-to-seal routing | `SessionRouting.active`, over process hints and the markers Binding writes | plain Effect |
| 09 Record retention | `Records.gc`, skipping reviews with a live writer | plain Effect |
| 10 Capture generation publication | capture and refresh before the Review/Records commit selects a generation | plain Effect |
| 11 Ship-to-review attachment | Ship's attach, link, and repair paths | live machine, one path |
| 12 Ship child notices and parent wake | Ship's `live.progress.resting.driving.active` path | live machine, one path |
| 13 The Station's session-event tap | Station's `active.tap` | live machine, one region |
| 14 Ship progress and stop limits | `decideShip`, the next-step policy applied in `deciding` | pure policy |
| 15 Scoped settings replacement and reset | `SettingsStore`, permit per canonical path | plain Effect |
| 16 Settings wizard | the configure flow (`gui.ts`, `tui.ts`: no `xstate`) | plain Effect |
| 17 Panel seat allocation and coverage | seat status | projection |
| 18 Ledger adjudication, duplicates, and carry | `Entry` and `Ledger` transitions | pure transitions |
| 19 Region receipts and Liaison disposition | coverage transitions | pure transitions |
| 20 Prompt settings freeze | Review's `open.settings` | live machine, one region |
| 21 The Liaison's wait tool | `directorate_wait` over `ReviewObservation.observe` and its observer machine (chart 36); replaces the 1 s poll | plain Effect |
| 22 Host activity observation | `readHostSessionActivity` (`platform/host-record.ts`) | plain Effect |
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
