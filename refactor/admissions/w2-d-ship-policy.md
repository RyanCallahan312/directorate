# Ship handoff and next-step admission

Receiver: `26a513d82ef7e784342a9df4745ad48d334a39f4`. Behaviour baseline: `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`); Node 24.11.0 and the receiver's locked package-local Effect 4.1.0.

## Prior proofs retained

- [Reconciliation](w2-d-reconciliation.md) already admits the four outcomes, relocation precedence, old-boot recovery, and absent/fractional/exact callback grace. The corresponding five ledger records are unchanged. This unit adds no clock sample, duration, or status.
- [Pure policy](policy.md#named-mutants) admits the saved review decision schema and executable `Ship: named decision witnesses match exhaustively and Proceed carries the right step`, including the false-pause and wrong-step controls. Its tagged cases and component schemas remain the same declarations, with no new stored codec or boundary export.
- The existing `ship-evidence.test.ts` history checks use the real host-shaped messages, not a substitute result. Its `proven: no settled turn since the input proves nothing yet` case distinguishes seeing a promoted input from proving the resulting turn. The actor-level P4 guard additionally checks that seeing a render must not send a new continuation.

## Decision comparison (§4.5)

`bc7275e` keeps the receiver's original `decideShip` in use and compares it with the proposed implementation on 10,000 real inputs (`w2-d/step/real-inputs`, all 19 correlated recipes exercised and more than 9,000 distinct generated inputs). It encodes each real decision with its own `ShipDecisionSchema` and compares the entire serialized value: tag, step payload, reason and prompt text. The recipes combine actual seal/ledger values with missing or empty reads, unfinished and incomplete reports, current and drifted fingerprints, missing Seats before simultaneous errors, PR/commit notices, carried resolution, and matching and nonmatching prior steps around both limits. Neither implementation is mocked. A paragraph-break mutation in candidate re-check text fails with replay `[1,"w2-d/step/real-inputs",20,0,[3,1,0,0,0,0],"PropertyError"]`.

The switch deletes the temporary comparison copy. Checking whether there is readable review evidence, deciding from a reported review, and constructing a choice subject to run limits are distinct policies. Review accounting is derived from the existing step variants, not from a second set of stored names. The handoff implementation changes only by comment removal; its three forthcoming stored-state caller renames remain a separate contribution.

## Ledger closure

`refactor/ledger/resolutions/w2-d-handoff-step.json` supplies 32 handoff and 10 step witnesses. Deterministic tests in `ship-handoff.test.ts` exercise the real policies for exact promotion, child-notice clocks, automatic/manual durable intent, refusal, same-marker render retention, and stamp idempotence. `ship.test.ts` retains its earlier end-state and prompt assertions and adds explicit panel/error/empty-read precedence and overlapping step limits. For baseline replay, the handoff overlay uses legacy numeric clocks and a legacy string boot, and omits the separately admitted reconciliation tests; it does not replace any function under test.

The matched `sem-base` run caught all 15 single-site edits at the selected test's assertion, not a schema defect or timeout. `verify-matched.py` and the corresponding TAP are part of the handoff collateral:

| Policy | Matched negative observations |
| --- | --- |
| Exact handoff | A non-user marker supplies the wrong role; a stale notice wakes; a manual submission is wrongly superseded; uncertain refusal loses its exact inbox; a different marker clobbers the render flag; a matching stamp does not append. |
| Review evidence | Observation error takes precedence over missing Seats; an empty error is ignored; an empty fingerprint is accepted; a finding outranks drift; an empty re-check with no resolved carried item concludes. |
| Terminal and limits | A seen input without a settled turn proves success; a finish re-check does not consume review allowance; round 30 does not stop; repeating the exact step still proceeds. |

## Shared boundaries

On the actual receiver plus this patch, the unmodified P4 control had a green baseline, and both exact catalog edits together failed `every input Ship sends follows durable intent and a delivered, successful turn` with `no automatic continuation is sent while the session executes a turn, at step 7 (render)`. This reproduced the catalog's retained replay. None of the 11 checked shared control edit sets lost applicability.

The actual dependency graph has no import-boundary violation at either policy. Only the plugin entry reaches these two modules; GUI, TUI and RPC do not. Against disposable copies of the actual files, adding an import of `index.ts` to the primitive `step.ts` produces the exact upward-import violation, and exporting `decideShip` from `rpc.ts` adds `step.ts` to the observed RPC value closure. Neither mutation is part of the patch.

The ledger check prints the same single pre-existing out-of-scope diagnostic as the pinned receiver: `A1-996bc9ee25bf7f2b`, the ambiguous original Ship actor comment at line 180. The one owned state-vocabulary caller hunk still applies without edits.
