# Ship reconciliation decision admission

The host observation and clock sample determine a tagged decision. The machine handles the four outcomes exhaustively, applies the deletion guard before committing a relocation pause, and distinguishes an answered missing observation from a successful wait. No event, state, registration, or reply channel changed.

## Behaviour check (§4.0)

The cutoff test passed on archived `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`) using its actual `reconciliation` and `ShipState`. The test-only overlay used bare legacy finite numbers in place of the candidate's branded finite numbers. Changing only the base `settling` comparison from `<` to `<=` failed at `the exact grace cut proceeds`. The test covers a quarter millisecond on both sides of 10 seconds and the distinct missing-settlement case. Existing focused cases cover a busy host, relocation precedence, prior-boot recovery and uncertain admission.

## Equivalence (§4.5)

`a3c7c0fa3596f5c79c0203c633c50c15fc894337` runs both decision implementations for 10,000 observations (`w2-d-reconcile`, asserted run count). It compares the branch and, for relocation, the entire proposed pause. Varying boot, settlement presence and fractional age, activity, relocation and uncertain admission changes host evidence, not identity. Replacing the new relocation pause's reason failed the property with a shrunk witness that moved locations. The switch deletes the old decision and temporary test, retaining the exact cutoff test and the relocation write assertion.

Raw logs: `reconcile-base-{green,inclusive-red}.log`, `reconcile-equivalence-{green,write-red}.log`, and `reconcile-final-ledger.log` under the lane's `.turbo/w2-d/`.
