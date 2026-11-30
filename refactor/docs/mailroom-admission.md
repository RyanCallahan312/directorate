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
