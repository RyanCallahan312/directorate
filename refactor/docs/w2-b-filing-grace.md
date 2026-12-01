# Deadline filing grace

The grace interval starts at the review deadline and does not reopen the locked budget phase. The review owes deadline filing at the first instant at or after deadline plus two minutes, not one millisecond later.

The admitted `P-CLOCK: exact drain, lock and grace boundaries` property in `test/machine-protocol/policy/review.ts` checks the same seal immediately before, at, and immediately after the cutoff. Its paired baseline negative, `CLOCK-grace-exclusive`, changes `>=` to `>` and fails `P-CLOCK grace exact boundary` ([policy admission](../admissions/policy.md)). This property is run by `test/semantic-policy.test.ts`; the ledger registry does not index the nested policy registration directly.
