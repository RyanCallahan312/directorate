# W2-b: startup capture and launch origins

Receiver: `5bc29c229e85abd7b14d741b702adfa4d72d7d16` (check-04 plus the restored runtime InnerDoor import). Frozen baseline: `e6e803f37e77c69426cb72983c4c773f323b34c8` (`sem-base`).

The [ledger resolution](../ledger/resolutions/w2-b-capture-launches.json) lists 12 original rows: eight from `capture.ts` and four from `launches.ts`. The separate Bureau caller patch only updates the table import; no actor, hook, shared test, or callable contract changes. The [table split](../docs/w2-b-capture-launches.md#capture-request-ownership) does not move the allocation out of its activation.

## Verification to reproduce

- P1: run the frozen capture cases in `test/review-actor.test.ts` and the paired-journal cases in `test/records-journal.test.ts`. The owned `test/review-capture-commit.test.ts` checks cancellation through a caller-owned latch without interrupting the waiter, and trips that same latch while blocked inside real Records commit. The final pair is read through Records, not inferred from the capture output.
- P7: run `test/review-launches.test.ts` and `test/dispatch-origin.test.ts`. Run F1 with `--only F1 --verbose --jobs 1` on `sem-base` to keep its original mutation target and original registered test. On the receiver, the frozen literal no longer matches `bureau.ts`; a receiver `--applies` failure is not a caught mutant.
- Exact source comparison uses the original receiver `capture.ts` and `launches.ts` loaded at their own module URLs, then the edited files, with xorshift32 seed `0x5742b707`. The 10,000 capture schedules cover success, explicit latch, typed failure, defect, missing writer and interrupted actor work. They check request consumption, actual job cleanup, reply, cause, and commit order with deterministic Records and startup seams. The 10,000 launch schedules use the live Review actor and process hint ports for same- and other-parent local origins, an unserved seal's hint, and a missing call.

The runnable drivers and logs are kept in the receiver's sibling evidence directory, located by `$TMPDIR/opencode/sem-capture-launch-receiver.path`.
