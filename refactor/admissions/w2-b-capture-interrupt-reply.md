# Capture job interrupt reply

This test-only follow-up is separate from the 12 capture/launch ledger rows and the F1 repin. It uses the `ReviewBureau.capture` wire on `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`) and receiver `5bc29c229e85abd7b14d741b702adfa4d72d7d16` with the capture/launch feature patch and Bureau import applied.

The original activation-close guard passed even if the job's interrupt-only result was misclassified. The new fixed schedule enters the attempt, samples the real Review's `capturing` state, and releases a barrier that lets only the attempt call `Effect.interrupt`. The activation is not closed, the caller stays waiting, and its latch is not tripped. The test checks `WriterStopped` and the exact `reviewClaim(id)` key. The mutant changes only the job's interrupt-only reply to `CaptureCancelled`; its writer-end fallback is unchanged.

The same test file distinguishes the other paths: a caller interrupt interrupts its wait and trips the latch; deliberately tripping the latch without interrupting the caller returns `CaptureCancelled`; a mixed cause retains both the typed failure and the interruption.

Run `node --test --test-timeout=10000 test/review-capture-commit.test.ts` in each package. For the mutant run the same test file with `W2B_MUTANT=actor-stop`, `--import "$out/mutant.mjs"`, and `--test-name-pattern='^a live capture attempt'`, where `$out` is the receiver evidence directory. Run the three invocations under `sem-exclusive.lock`; `verify-interrupt-reply.zsh` records their exits and full logs.

Both unmutated revisions passed all five tests, including the exact key check (`interrupt-original.log`, `interrupt-candidate.log`). The job-reply-only mutant ran one test and failed with `expected WriterStopped, got CaptureCancelled`; it neither timed out nor failed to load (`interrupt-mutant.log`). Formatting and isolated lint passed. The original frozen activation-close survivor is retained in `sem-base-mutant-actor-stop.log`.
