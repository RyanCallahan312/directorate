# Ship Office preservation

The Office cut uses the actual capability assembly at `26a513d82ef7e784342a9df4745ad48d334a39f4` (tree `465e52cb991220128032bdff2a5941bd2d1dce4a`). The earlier Office caller capture `fc53c93faaa44ae98260b3c6e2216f39464f3761` is not a compiled assembly.

## Writer scope correction

The input assembly captured the activation's full Context behind `Effect.context<Layer.Success<typeof shipCapabilities>>()`; that type argument does not filter the runtime service map. Re-providing it inside actor construction could replace the Pump's writer scope. `KeyedActorFamily.register` already captures the hydrate effect's requirements. The Pump provides those services outside its explicit `Scope.Scope = handle.resource` around `spec.hydrate`. The Office now lets `createEffectActor` use that writer scope directly. It still builds one `shipCapabilities` layer in `registerShip` and registers the same finalizers on either side of actor creation.

## Baseline and matched failures (§4.0)

On untouched `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`), `SEM_LANE=1 bun run --cwd packages/opencode-directorate controls --only I1,H2b,F5,D11,F3a,P4 --jobs 1 --verbose` reported `6 controls, 0 failing, baseline green`. The immutable report (`git show e6e803f37e77c69426cb72983c4c773f323b34c8:packages/opencode-directorate/test/controls/RESULTS.md`) also records the rule, mutant, exact guard and the matched failures:

| Control | Matched failure on the frozen driver |
| --- | --- |
| I1 | An unheard event didn't yield reconciliation after writer bring-up (`tap-shares.test.ts:187`). |
| H2b | A context hook exceeded 10 seconds of test-clock time with storage held (`hook-bounds.test.ts:237`). |
| F5 | Dropping the post-stop write join let the closer return at the wrong time (`ship-landed.test.ts:113`). |
| F3a | The notice waiting in the inbox wasn't recorded (`ship-handover.test.ts:173`); the six additional transfer guards also failed. |
| D11 | The gap didn't produce the one reconciliation following the held watch job (`ship-actor.test.ts:602`). |
| P4 | A render advanced Ship while the turn was still executing (`property.ts:19`). Replay `[0,"20261127",13,3,[7,3,3,3,2,4,4,3,5,2,2],"PropertyError"]`. |

The test extract and raw replay logs are alongside the Office worktree, not production adapters. The paired controls exercise actual actors, context hooks, handover, and the claim and lease; a port-level comparison does not prove those runtime properties by itself.

## Frozen inventory

The immutable ledger inventory contains 33 blocks in the original `office.ts`: two auto-cleared banners and exactly 31 substantive IDs. The capability assembly does not claim any of those IDs. The Office resolution file contains exactly that 31-ID set. The whole-ledger check reports the same unrelated unresolved actor comment (`A1-996bc9ee25bf7f2b`) in both the input assembly and the Office worktree; it reports no unresolved Office rows.

The capability assembly's package typecheck reports `TS2345` at `test/ship-inbox.test.ts:680`: the W2-d fixture sends a `TERMINAL` event without the required `reason` property. No Office change modifies that fixture.

The Office production and ledger patches also apply unchanged on the paired assembly `1627940cbb1882f7155bdcbb665cc4b5db7fc9bb`. Its 31 remaining Office rows match the resolution file exactly once, completing the 188 original W2-e IDs. The input and paired Office worktree report the same three whole-ledger findings outside Office: `A1-996bc9ee25bf7f2b`, `A1-a0f772dfee1ca159`, and an ambiguous duplicate in `machine/reconciling.ts:134`. The recipient already has the `00321dad` recorder and the wire cases.

On the scope-corrected capability assembly, `bun run --cwd packages/opencode-directorate test:file test/ship-handover.test.ts test/ship-landed.test.ts` passed the handover guard, the stale write-bucket completion guard, and the guard that holds the claim and lease until the write lands.

The isolated control overlay on that assembly reported `4 controls, 0 failing, baseline green` for `P4,I1,F5,H2b`. Each matched the same guarding assertion as the `sem-base` run. P4 replayed the same shrink token; the guards for I1, F5 and H2b had moved to lines 317, 151 and 238 respectively. Catalog, G5 and Atlas edits are proposed separately from the Office source.

The unchanged `a reload in the middle of an automatic submission leaves its intent and outcome on disk, pauses on the uncertain input, and never resends it` passed both on untouched `sem-base` and with the Office fix; on `26a513d` it failed at `ship-actor.test.ts:310` with `handled` instead of `pending`. All three runs used the same named filter in `test/ship-actor.test.ts`. In the joined harness, `--test-name-pattern="Ship protocol:" test/machine-protocol.test.ts` passed all nine cases against the real Ship and Review layers with the `00321dad` recorder. `controls --only P5 --jobs 1 --verbose` also passed its clean guard and caught the mutation at `mailroom.test.ts:570`.

On the final recipient (`1627940` plus Office), all three handover and landed-write tests, all nine joined protocol cases, and the P5 control passed again, using the recipient's already-integrated recorder.
