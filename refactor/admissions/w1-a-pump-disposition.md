# W1-a · Pump disposition

Scope: [audit](../docs/w1-a-ledger-audit.md) rows 74, 84, 88, 92, 118, 120, and 128. The source references below are to the original `packages/opencode-directorate/src/platform/mailroom.ts` in `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`). The audit’s Plan column proposes schedules; it does not establish stronger contracts than those source blocks.

**§4.0 replay:** all six checks passed on the candidate and unchanged `sem-base` production. Ten matched negatives reached their named assertions. Targeted candidate lint, formatting, and typecheck passed.

The [driver](../../packages/opencode-directorate/test/mailroom-pump-disposition.test.ts) uses the real Mailroom, reply channel, Pump, claims, and XState Effect runtime, with a controlled family writer. Latches hold the writer before a commit or after a reply; the test clock does not advance. A temporary file is the writer’s durable state. A read-back ask reads the file without changing it. No assertion depends on the names of Pump states.

| Row and ID | Resolution and scope |
| --- | --- |
| 74 `A1-63e406d7deb60c81` · 1340 | A reply does not end the caller’s separate wait while the writer remains busy; stopping the writer ends that wait without an idle snapshot or elapsed-budget advance. Independent busy and stop mutants fail the unchanged witness. The candidate exercises the family-reader seam using the shared test adapter. Production Review, Binding, and Ship each implement the same stopped-error recovery in their `machine/selectors.ts`, but the fixture does not run those adapters individually. |
| 84 `A1-3142b97157c74ea5` · 223 | With its accepted ID recorded, a stopped writer’s unanswered caller gets `WriterStopped` regardless of whether the still-held work will land. A later read observes the actual stored total in both cases. Offers and hydration counts rule out replay. P5 distinguishes taking the transition as the answer. |
| 88 `A1-bb37b95d1287fb52` · 386 | A request still queued when its incumbent Pump stops is first offered to a successor. That writer stops without accepting the request; a fresh writer accepts the same ID. A mutation classifying the never-offered queue entry as a pre-admission writer stop prevents that successful second delivery. |
| 92 `A1-974b0bbb827510ce` · 1900 | The same caller exercises requeue → rehydrate and rehydrate → three requeues. In the reverse fixture the first writer ignores the offer and stops. The real claim capability holds attempts 2–4 before granting; public eviction closes each claiming Pump with the request still queued. The same ID is offered on claim 5 and completes. The assertion includes both the caller’s terminal result and claim-attempt count. |
| 118 `A1-b7a5254ab52b7dc6` · 845 | A cancelled admitted request gets interrupted, sends its exact ID to the writer, forgets the answer slot, and keeps the next write behind the held commit. The answer-versus-stop side is covered separately by row 84; the original does not prescribe a single compound schedule. |
| 120 `A1-d7e470901aefd9bf` · 941 | After three busy receipts for one ID on the same writer, the ask fails `NotAdmitted`. Separately, successive stops without admission give exactly one replacement for the same ID, then fail `WriterStopped`. The two limits are distinct; no comment requires a single request to exhaust both. |
| 128 `A1-3779c3831a14f2dc` · 1700 | The fixture stops the writer synchronously from the subscriber notified of its admitted snapshot. With the installed XState Effect runtime this defers the stop to the end of the macrostep, where the stop precedes receipt completion. This makes the accepted ID, not the lost receipt, authoritative. Treating all such stops as pre-admission fails the guard. |

## Executable witnesses

Locations are in `packages/opencode-directorate/test/mailroom-pump-disposition.test.ts`. Digests are the ledger’s parsed test fingerprints.

| Rows | Line | Ledger destination | Digest |
| --- | --: | --- | --- |
| 74 | 283 | property | `87238a639cd74b49b3a81c536710cb2ebff119cd123aec45df25d9f39f467fe4` |
| 84, 128 | 308 | regression | `d98e4cbc1d432ba02187844ae77f6f779c5d54ab10069325187120c395379166` |
| 118 | 372 | property | `bb61f728e18ebb4f3afe8b94e29167ae98ee5ac0ff3a7cdf2f758450d1797925` |
| 120 | 429 | property | `e7e178b76130981bd849144e282fad6cacae346ec1e9d338be26e1153c58b2d9` |
| 88, 92 (forward) | 471 | property | `d30b53519db28e913bcf2b1787c88239ba9d5a9579d7f350b304c92dfc7a621d` |
| 92 (reverse) | 513 | property | `0ea19e61a02528bafd0c25ba1d4a1d1d7f6036ba2300048d0e96934126e810f9` |

The branch witness for row 92 is `retryUnserved` at `packages/opencode-directorate/src/platform/pump/submit.ts:24`, digest `6d8f074121f5377ad3fa95c0e849a1168cf2a924b8628a39a810126241caaed4`.

## §4.0 replay

From either tree, run only the disposition leaf (under the canonical shared lock):

```sh
/usr/bin/lockf -ks "$TMPDIR/opencode/sem-exclusive.lock" env SEM_LANE=1 \
  bun run --cwd packages/opencode-directorate test:file test/mailroom-pump-disposition.test.ts
```

The candidate is `7a80735f6abe6a56ba34db1de3ae89ccc811f268` plus the new leaf. For the baseline, extract `git archive sem-base` to scratch, `bun install --frozen-lockfile`, and overlay the leaf with only the old registration adapter: `Claims.layer`/`Claims` in place of `writerCapabilities`/`WriterClaims`, `Mailroom.office` instead of `KeyedActorFamily.register`, and `accepted`/`busy` callbacks in place of `readersFor`. Import the request ID schema and type from the baseline `mailroom.ts`. Keep the claim delay, writer, cases, and assertions identical. Each negative selects the corresponding static test title with `--test-name-pattern` and applies just the stated edit to a fresh copy of the baseline `src/platform/mailroom.ts`.

| Rows | Baseline negative edit | Assertion reached (exit 1, one selected case) |
| --- | --- | --- |
| 74 | In `idle`, replace the wait predicate `!spec.busy(snapshot)` with `true`. | `reply alone did not finish a busy ask`: the caller already returned `1`. |
| 74 | In the caller’s post-answer wait only, replace `idle(actor)` with `waitFor(actor, (snapshot) => !spec.busy(snapshot)).pipe(Effect.catchTag("ActorStoppedError", () => Effect.sleep("1 millis")), Effect.asVoid)`. Keep the caller’s existing timeout and leave the Pump and shutdown untouched. | `stop released the waiter at the same clock time`: the caller remained pending (`undefined`) instead of returning `Exit.succeed(1)` at the frozen cut. |
| 84 | P5: in `answer`, replace `envelope.reply.pipe(Effect.as(true))` with `Effect.succeed(true)`. | `admitted stop settled without an answer`: caller still pending. |
| 88 | In the `stopping` entry only, settle `queuedIds(context.queue)` as `"rehydrate"` instead of `"requeue"`. | `a prior requeue did not spend the rehydrate`. |
| 92 (forward) | In `submit`’s retry policy, after the normal charge, also set `left.rehydrate = Math.max(0, left.rehydrate - 1)` for `error.reason === "requeue"`. | `a prior requeue did not spend the rehydrate`. |
| 92 (reverse) | Separately, after the normal charge, set `left.requeue = Math.max(0, left.requeue - 1)` for `error.reason === "rehydrate"`. | `rehydrating did not spend any of the three requeues`: `WriterStopped` after 4 claim attempts, not success `10` after 5. |
| 118 | In the serving `answering.CANCEL` branch, omit `enq(actions.cancel, { id: event.id, self })` but still settle as cancelled. | `writer got the exact cancelled request`: no cancelled ID. |
| 120 | Change `ADMISSIONS` from `3` to `2`; separately change the retry budget’s initial `rehydrate` count from `1` to `2`. | Two busy offers instead of three; three pre-admission attempts instead of two, respectively. |
| 128 | In `offer`’s `ActorStoppedError` handler, return `"stopped"` without checking `spec.accepted(actor.getSnapshot()) === id`. | `admitted stop settled without an answer`: caller still pending. |

For row 74, the earlier edits removing `ActorStoppedError` recovery from `idle` outright (`idle-stop.log`) and bypassing it only in the caller’s post-answer wait (`ask-idle-stop.log`) both timed out at the test-file level. Neither run is counted. The passing witness and prior busy-negative were not rerun because the test was unchanged. All original logs and scratch diffs are retained in `$TMPDIR/opencode/w1a-pump-disposition.x3cfh1vh`. The one new run is versioned separately under `v2-row74/` (`caller-delay.log`, `caller-delay.diff`, `overlay.sha256`).
