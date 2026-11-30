# Mailroom admission evidence

## Stand-down intent

**Positive:** The stand-down test in `test/mailroom.test.ts` was run on the archived `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`) source and test helpers with the installed workspace runtime. It holds a real family's flush, sends suspend → resume → suspend to the Mailroom, then releases the flush and observes final admission, claim release, and the next resumed write.

**Negative:** In only that archived copy's `platform/mailroom.ts`, replace `standingDown`'s `SUSPEND: ({ context }) => ({ context: { ...context, resume: false } }),` with `SUSPEND: {},`. Running the same test exits 1 at `latest intent suspends` (actual `true`). The worker finishes; no mutation to the driver, producer timing, test clock, or assertion is needed.

From a baseline checkout with its dependencies linked, run:

```sh
node --test --test-timeout=5000 \
  --test-name-pattern='latest stand-down intent' \
  packages/opencode-directorate/test/mailroom.test.ts
```

## Quiescence is not posted completion

On the same archived baseline, an entered callback holds its own completion after the write and after the Pump becomes idle. The test observes that `mailroom.settled` is true while joining `post(...).settled` is still pending; releasing the callback makes the join return the original answer. The one-sided mutant added `posting.size === 0 &&` to `settledUnsafe`. The same test exited 1 at `callback is not quiescence`; its failure finalizer released the callback so cleanup finished. The candidate names are `isQuiescent` and `afterHandled`. The native inspection slot continues to use `settled`.

## Middle process-lock cancellation

On archived `sem-base`, the unmodified `keyed-lock.test.ts` passed. The single-site mutant replacing the process tail's `await ahead;` with `await Promise.resolve();` failed `a process lock's waiter interrupted in line passes its turn on without letting the next in early`: the guard saw `['third']` before the incumbent released rather than `[]`.
