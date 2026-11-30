# §4.6 — mixed-revision reload

`packages/opencode-directorate/test/reload-overlap.test.ts` runs `live cross-copy reload` in a fresh process for each activation order. Each process loads two real source graphs. The test observes actual ESM resolutions of Effect, XState, the Effect adapter, and the OpenCode SDK; the virtual clock that drives both activations is part of the observed deadline behavior. The old tree comes from the shared `withRevision` overlap loader, not another install. The parent puts HOME, TMP and the worker's state, config and Git fixtures under its own private directory. On abort it kills the worker group and waits for close and group exit before cleaning up either the private directory or the old source. Failures include both output streams.

## Positive runs

From a detached worktree at `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`), overlay this driver, the test-only harness/globals/logs changes, and the canonical revision loader (`aa23d43`), leaving `src/` and `test/stored/` untouched. Install the locked dependencies once. Commands are relative to the worktree root:

```sh
git diff --exit-code sem-base -- packages/opencode-directorate/src packages/opencode-directorate/test/stored
DIRECTORATE_OVERLAP_REFERENCE=refs/tags/sem-base bun run --cwd packages/opencode-directorate test:file test/reload-overlap.test.ts
bun run --cwd packages/opencode-directorate test:file test/reload-overlap.test.ts
```

Node 24.11.0, Bun 1.3.14: **3/3 completed** for base/base and **3/3 completed** for the permanent release pin (`v0.2.0`, `ff2190bdf5189834d6af1d19fa6004d1a1a99117`) against `sem-base`: two activation orders plus the stuck-worker abort check. No skips or timeouts. Same overlap schedule in each order, no random seed:

1. Hold a process permit, enqueue two callers from the other copy, cancel the middle caller, and join the holder and last caller in order. Two concurrent handover askers invoke an old-copy yield thunk once; cancelling the first leaves the second waiting and lets the incumbent finish once.
2. Start a review and a real Ship in the first activation. The host holds the Ship's failure write past its 10-second caller deadline. The first copy queues a review event absent from host history, and has a real subagent launch hint from its before-hook. An unrelated Location leaves the owed event alone.
3. Start the successor over the same Location and state. The old tap skips an event received first; the new tap takes it and replays the owed event, committing the child as completed and notifying the old copy's bulletin subscription. The successor also takes the launch hint, owed text, and reconcile mark once. Two unsuperseded Locations prove process-wide event-ID dedupe by restoring a session hint between deliveries of one deletion.
4. Close the old scope at its 30-second cap. The pending write still owns the Ship claim. The successor's real stop command asks the incumbent to yield. Interrupt one cross-copy claim waiter while another waits on that real handover; the incumbent still owns the claim, and no successor read precedes its one write. The successor reads the paused record before stopping the Ship and retains the same lease token and its own tap and inspection probe.
5. File the original review and bind the Liaison to a new one; a fresh Location running the receiving copy executes the real after-hook of a launch registered by the retiring copy. Without a local origin to fall back to, it uses the shared hint to interrupt the late child of the filed review and does not attach it to the replacement review. Finally hold the lease-file rename: the captured old-copy holding cannot be retained and its native `released()` promise waits for vacate.

The suite inspects all nine symbol slots before and after overlap. Seven versioned records and the native bulletin `Map` are fixed, nonenumerable global properties; only the lease registry has writable, enumerable, configurable installation. The harness/logger read `inspect@1` without installing it. The stuck-worker test waits for a child-written readiness marker, aborts, confirms both the group and its descendant are gone before cleanup, checks the two diagnostics streams, and then confirms both temporary roots disappeared.

**One-sided private move:** in a separate `sem-base` checkout, move only the candidate's `src/platform/keyed-lock.ts` to `src/platform/permit.ts`. Rename its `processLock` export to `processPermit`, update its source importers, and change only `loadCandidate` in `test/overlap/copies.ts` to import `processPermit` as `processLock`. Do not edit the historical bindings or add an old-name export/path. Run `DIRECTORATE_OVERLAP_REFERENCE=refs/tags/sem-base bun run --cwd packages/opencode-directorate test:file --test-name-pattern='mixed-revision reload:' test/reload-overlap.test.ts`: **2/2 completed**.

## Matched negatives

On the same detached worktree, apply each exact edit once to **only** the candidate under `packages/opencode-directorate/src/`. The archived `sem-base` side is unmodified. Restore the original bytes between runs. Substitute the row's `first` or `second` using `ORDER='candidate first'` or `ORDER='reference first'`, respectively:

```sh
DIRECTORATE_OVERLAP_REFERENCE=refs/tags/sem-base \
  bun run --cwd packages/opencode-directorate test:file \
  --test-name-pattern="mixed-revision reload: $ORDER" test/reload-overlap.test.ts
```

**22/22 caught** (all original 21 plus the real-hook-only hint mutant): each command completed one selected schedule, exited `1` on the listed assertion, and did not time out or fail at import. The baseline source and fixtures were unchanged after restoring the mutants.

| Property | Order | Exact single-site edit | Assertion |
| --- | --- | --- | --- |
| CL/ST-P4, CL-P2 — claim slot | first | `platform/claims.ts`: `/claims@1` → `/claims@2` | `the returning copy shares a native handover Promise` |
| CL/ST-P4 — fixed layout | first | `platform/claims.ts`: `const LAYOUT = 1;` → `const LAYOUT = 2;` | `the second copy opens the installed claims layout` |
| CL-P2 — handover joins | second | `platform/claims.ts`: `if (pending !== undefined)` → `if (false && pending !== undefined)` | `two askers invoke the old thunk only once` |
| CL/ST-P4 — claim does not escape close | first | `platform/mailroom.ts`: after `yield* fence;` immediately before `const finishing`, add `yield* claims.releaseAll(epoch);` | `old claim survives the close cap and the pending write` |
| CL/ST-P4, Ship landed — join pending storage | first | `workflow/ship/logic.ts`: in `landed`, `[...(steps.get(sessionID) ?? [])]` → `[...(steps.get(sessionID) ?? [])].slice(0, 0)` | `old scope hit the close cap` (`0` vs `30` seconds) |
| W1a-P08 — process permit sharing | second | `platform/keyed-lock.ts`: `const table = shared();` → `const table = freshTable();` | `the second copy queued behind the first` |
| W1a-P08 — predecessor survives middle cancellation | second | `platform/keyed-lock.ts`: `await ahead;` → `await Promise.resolve();` | `cancelling a waiter did not skip its predecessor` |
| L4 — same live lease across user close | first | `records/lease.ts`: `if (count > 0)` → `if (count > 1)` | `lease survives the old close` |
| L4 — native released thunk settles after vacating | first | `records/lease.ts`: in `released`, `!isRunning(snapshot)` → `!isRunning(snapshot) \|\| snapshot.matches("releasing")` | `released stays pending until vacate ends` |
| L4 — lease install flags | first | `records/lease.ts`: `Reflect.set(globalThis, SLOT, made);` → `Object.defineProperty(globalThis, SLOT, { value: made });` | `lease@1 install flags` |
| ST-P8 — owed Location | second | `platform/station.ts`: `return kept.filter((entry) => entry.location === location);` → `return kept;` | `another Location did not take the owed event` |
| ST-P8 — owed slot/replay | second | `platform/station.ts`: `/owed-events@2` → `/owed-events@3` | `the new tap applied the owed event absent from host history` |
| CL-P3 — owed text | second | `platform/claims.ts`: after `owed.left.delete(key);`, `return text;` → `return undefined;` | `the second copy received the retiring writer's text` |
| CL-P3 — reconcile mark | second | `platform/claims.ts`: `Effect.sync(() => owed.reconcile.delete(key))` → `Effect.sync(() => false)` | `the second copy took the reconcile mark` |
| CL-P3 — launch hint | second | `platform/claims.ts`: after `owed.launches.delete(call);`, `return seal;` → `return undefined;` | `the returning copy found the launch's original seal` |
| CL-P3 — real launch receipt | second | Same site, `return seal;` → `return call === "return-after-reload" ? undefined : seal;` | `the other copy stopped the child belonging to the filed review` |
| CL-P3 — bulletin slot | second | `platform/claims.ts`: `/bulletin@1` → `/bulletin@2` | `the second copy heard the first copy's announcement` |
| CL-P3 — fixed bulletin install | first | `platform/claims.ts`: `Object.defineProperty(globalThis, BULLETIN, { value: made });` → `Reflect.set(globalThis, BULLETIN, made);` | `bulletin@1 install flags` |
| CL-P3 — real commit announces | second | `workflow/review/bureau.ts`: `Stream.runForEach(() => claims.announce(key))` → `Stream.runForEach(() => Effect.void)` | `the replay commit woke the other copy's bulletin subscription` |
| ST-P6 — tap precedence | first | `platform/station.ts`: `return tappers.includes(activation) && tappers.at(-1) !== activation;` → `return false;` | `the older tap did not hear the event` |
| ST-P6 — process-wide heard IDs | first | `platform/station.ts`: `if (ring.ids.has(id))` → `if (false && ring.ids.has(id))` | `the other Location suppressed the same event ID` |
| W1a-P08 — inspection cleanup is per activation | second | `platform/mailroom.ts`: `inspection().settled.delete(epoch);` → `inspection().settled.clear();` | `inspection sees both active probes` |

The host shows the landed record, replay payload, cross-copy launch receipt, lease token and final vacate. Process seams establish the claim epoch, native queued promises, and one-shot transfers. The owed event, carry text and reconcile mark enter through their real storage APIs; this test does not force each producer failure that can owe them. The Ship handover and both subagent hooks are real producers/receivers. This overlap check does not replace the independent process-death, heartbeat-loss, or arbitrary schedule suites.
