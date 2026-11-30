# §6.6 kernel values

## Write ordering

`test/ship-bounds.test.ts` → `Ship write numbers count prompt intent and render writes, not attach intent or no-op render`: the real Desk writes/removes the separate attach intent, then the registered `submitted` effect persists the prompt intent, calls the host, and persists the outcome. The host sees the intent before send. The outcome's receipt is **2**, a no-op render gives no receipt, and the physical render's receipt is **3**. The test also checks all five native storage operations in order. An authoritative load between the attach mutations still reports no Ship record.

On untouched `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`) the check passed **1/1** with a test-only overlay of the new registration and the fake host's synthetic callback and mutation log. The overlay used baseline production imports and its existing Desk fixture. A separate archive with the same overlay and only `commitRender`'s `written += 1` removed after `storage.write(sessionID, write)` exited **1** at `only the physical render counts` (**2 !== 3**). Run from each archive or the candidate with this package-local selector:

```sh
bun run --cwd packages/opencode-directorate test:file --test-name-pattern '^Ship write numbers' test/ship-bounds.test.ts
```

Candidate control `KRENDER` applies the equivalent single edit to the branded increment. `KADOPT` presents receipts in order 2, 1, 2 to the candidate's adoption function, with distinguishable Ship states. The first receipt wins and the stale and equal completions both leave its context intact. Unconditional adoption fails `older write must not be adopted`. This tests the completion gate, not the separate authoritative load path.

## Wire and type boundaries

- `test/arbitraries.test.ts` checks raw `EpochMillis` decode and encode with `Object.is` over all **14** existing `wire/cases.ts` epoch inputs: zero, negative zero, fractions, subnormal values, date edges and adjacent out-of-range values, unsafe integers, and the largest finite magnitude, with both signs where applicable. `KEPOCH` replaces `Finite` with `Int` and fails on the fractional case. Non-numbers and nonfinite numbers reject. The existing mixed-wire check separately observes raw negative zero on its original numeric fields; canonical JSON writes `0` on both sides. See [the wire baseline and its matched mutations](wire.md).
- `KBOOT`: the positive twin constructs a `ClaimHolder` with an `ActivationId` and a Ship run with an arbitrary legacy `BootId`; substituting the activation epoch as the run's boot fails only at **TS2322, line 7**.
- `KWRITE`: the positive twin constructs a Records `StoreVersion` and puts a branded `WriteNumber` in Ship's context; an epoch with the same numerical value fails only at **TS2322, line 5**. Records still compares its file stamps for equality.

```sh
bun run --cwd packages/opencode-directorate controls --only 'KBOOT,KWRITE,KEPOCH,KADOPT,KRENDER'
node packages/opencode-directorate/test/wire/admission.ts packages/opencode-directorate
```

All five controls caught their matched negative with a green candidate baseline. The independent `sem-base` ↔ candidate wire run passed **6/6**, including exact bytes in both directions and fresh leases with unusual finite epochs.

The lease's `acquiredAt` remains payload only; mtime remains the freshness authority. Ship's stored epochs and handover epochs are compared as numbers, not converted to calendar instants. The `claims@1`, `taps@1`, and `owed-events@2` values and install rules remain native.

The independent baseline archives, overlay diff, one-sided production diff and runner logs are in OpenCode scratch `kernel-values.iOJulB`.
