# §4.6 · Single-version schedule admission

The collected tests each run one fixed boundary trace plus 12 generated cases. The generated inputs vary only legal operations at the named synchronization points; they do not send internal machine events or assume a global ordering across keys, Locations, or detached effects. Each case has a new clock and fresh identifiers or a private filesystem root. The test log harness checks warnings and process-global cleanup.

| Driver in `packages/opencode-directorate/test/` | Owner | Default seed | Generated choices and observations |
| --- | --- | --- | --- |
| `mailroom-schedules.property.test.ts` | W1-a | `0x4a23` | Rotate the hot key among three keys, choose the incumbent among two activations, vary the first write amount, and swap post/tell order. Two independent keys can proceed while the hot write is held. A queued ask is withdrawn; a typed command refusal is not an interrupted exit, and the next ask still succeeds. Interrupting a post's join does not withdraw the post. On the hot key, the durable trace is FIFO, each hydration asserts no other live writer, and a real handover waits for the incumbent's gated commit. Close is still pending at 29,999 ms and returns at 30,000 ms; ownership and `afterDrain` remain, and the post callback completes once before `afterDrain` closes. |
| `records-lease-schedules.property.test.ts` | W1-d | `0x6c07` | Vary which PID holds, the number of real filesystem heartbeats, and how long a fresh crash fixture has sat. A clock barrier waits for each heartbeat timer, then stalls the holder without closing its lease. Exactly 90 s after the last beat another server is refused; one millisecond later it reclaims. The resumed old holder detects loss and cannot vacate the replacement. A still-fresh leftover changes from retained to reclaimable when the same-host PID is removed from the injected liveness view. |
| `station-tap-schedules.property.test.ts` | W1-b | `0x5b19` | Vary tap start order, duplicate count on the foreign Location, and normal end vs. typed stream failure. A failed Review share owes the payload under the current `TappedAt` key and calls `missed`. The other Location handles its own marker but neither hears the retained live ID nor takes the owed payload. After the armed 4,999→5,000 ms backoff, the owing tap reopens, marks its gap, then applies the payload only to Review, before its next live event. |

## Baseline and replay

The three permanent files were copied verbatim to a `git archive sem-base` checkout (`e6e803f37e77c69426cb72983c4c773f323b34c8`), with the checkout's dependency paths linked to the installed workspace dependencies. The actual baseline production modules and test helpers ran there; no refactored implementation was substituted. Both commands passed all three files:

```sh
node --test --test-timeout=15000 packages/opencode-directorate/test/*-schedules.property.test.ts
DIRECTORATE_SCHEDULE_SEED=202613 node --test --test-timeout=15000 packages/opencode-directorate/test/*-schedules.property.test.ts
```

The override is a seed string, accepted by Effect's arbitrary runner. Run an individual file to isolate the domain. The existing real child-process lease test remains the witness for actual stop/kill behavior; the generated lease cases model liveness through `ProcessIdentity` so they can control the exact heartbeat age without signals or wall-clock delays.

## Matched mutations

Each row was applied **alone** to the indicated `sem-base` source in scratch. Its permanent driver exited `1` with the listed assertion (not a timeout or failure to load); the source was restored before the next run. Use `node --test --test-timeout=5000 packages/opencode-directorate/test/<driver>` with the corresponding filename above. The named assertions fired on the fixed inputs below, before randomized cases.

| Driver | Baseline mutation under `packages/opencode-directorate/src/` | Fixed case / failed assertion |
| --- | --- | --- |
| Mailroom | `platform/mailroom.ts`: in live idle, swap the first two queued entries when both are request envelopes, then use the normal dequeue logic. | `{ amount: 1, hot: 0, postBeforeTell: true, reverse: false }` · “queued post and tell both precede the last ask”. |
| Mailroom | Set `CLOSE_DEADLINE` to `Duration.millis(29_999)`. | Same case · “close still joined at 29,999 ms”. |
| Mailroom | On closer timeout, call `claims.releaseAll(epoch)` while the background drain is still pending. | Same case · “at cap incumbent still owns hot claim”. |
| Mailroom | Replace the bounded `Fiber.awaitAll([...posting])` step of the finish chain with `Effect.void`. | Same case · “root still owns unfinished posted callback”. |
| Lease | `records/lease.ts`: use `now - mtime >= STALE_MS` for reclaim. | `{ beats: 1, crashDelay: 0, reverse: false }` · “exactly 90 seconds old is still held”. |
| Lease | Remove only `\|\| !(yield* identity.isAlive(lease.pid))` from the local incumbent test. | Same case · “fresh same-host leftover is reclaimable once PID is gone”. |
| Station | `platform/station.ts`: call `firstHearing` with `` `${location}:${id.value.id}` ``. | `{ end: false, foreignCopies: 1, reverse: true }` · “foreign tap skips already-heard live ID”. |
| Station | Return `kept` rather than the Location-filtered result in `takeOwed`, leaving removal unchanged. | Same case · “foreign tap cannot replay owed payload”. |

These schedules do not stand in for the mixed-version suite. They also avoid assuming that supersession is held across asynchronous operations or that losing a lease can forcibly interrupt a writer's commit.
