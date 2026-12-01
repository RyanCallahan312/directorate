# Review holding, state lifetime, and clock

Source for the preservation probes: `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`), with the original Review machine untouched. The positive and negative comparison children shared the package-local Effect 4.1.0 and XState 6.0.0-beta.5 installations.

| Witness | Positive | Matched negative |
| --- | --- | --- |
| Preserve version-only adoption and settings across it | Both baseline preservation tests passed using the original snapshot fields; the same assertions pass through the candidate projections | Drop returned version → “adopt version without a new seal”; re-enter open → “adoption does not re-enter open” |
| A capture may be served without a committed seal/version | Baseline and candidate capture gates hold output, then release exactly one committed pair | Existing capture/commit and cancellation controls in `refactor/admissions/protocol.md` cover the durable boundary independently of these routing stubs |
| Active state owns the exact filing/refresh payload | Newly added fixture checks correlated ID and exact `getInputs()` while invoked, no root field, and no payload after exit | Retain the filing payload on root → failed “no root filing” assertion |
| Exact typed Review output schema | Type-side decoding preserves class identity, `-0`, subnormal and large finite samples, and a fractional epoch; successful empty settings is allowed | Integer epoch rejects the fractional sample; untyped seal accepts a plain object |

Logs are retained under `$TMPDIR/opencode/`: `w2-a-review-holding-baseline.log`, `w2-a-review-holding-red-*.log`, `w2-a-state-input-witness.log`, `w2-a-state-input-red-leaks-to-root.log`, `w2-a-review-typed-clock-holding-probes.log`, `w2-a-review-output-schema.log`, and `w2-a-review-output-schema-red-*.log`.

The exact Window arithmetic comparison held 10,000 distinct endpoint and budget combinations, including 7,279 fractional drain thresholds. The old and new drain cutoff, phase, displayed remaining minutes, and filing grace agreed (`w2-a-window-equivalence.log`). The existing independent P-CLOCK admissions and floor mutant remain in `refactor/admissions/policy.md`.

The source move re-pins six controls: D7, A8, N4, N4b, N4c, and M1. Their original sem-base discriminators and the actual split's first matched run remain recorded in `w2-a-region-move-controls.log`. Re-run the moved semantic packet's repins on its actual combined parent; syntax/anchor matches alone are not a caught control.

## Non-KEY proof corrections

The preservation baseline was exported from `e6e803f37e77c69426cb72983c4c773f323b34c8`. The candidate starts at `41c546f216c4767a1b2109526a5b57b0f8d8e8eb`. The replay used the same package-local Effect 4.1.0, XState 6.0.0-beta.5 and `@xstate/effect` 1.0.0-beta.3 in both. The new test driver was adapted to the original public snapshot shape; no baseline production source was edited. Each negative replaced exactly one source anchor at load time in its own process.

| Boundary | Positive and discriminating negative |
| --- | --- |
| Quiet startup and no startup vigil | The existing quiet observer test detects the removal of `input.quiet`. A separate held-machine witness lets the host resume before the first 30-second watch, then checks what the first probe sees; enabling eager vigil fails the pre-watch assertion. A8 remains only the immediate, non-quiet settlement discriminator. `dueOnStart` explicitly excludes new captures and reported reviews. |
| `SealJson` root Window check | `test/contracts.test.ts` rejects a reversed root and round-trips equal endpoints. Removing `.check(windowCheck)` from the Seal root fails that exact test. `test/arbitraries.test.ts` exercises generated reversed wire values and `test/seal-aggregate.test.ts` tests the rebuild path; the standalone P-CLOCK Window decoder is not the root guard. |
| Filing outcomes | The real report test covers a gate hold and successful publication. The new held-machine witness distinguishes an unchanged successful decline from an invoke error: both return to open idle, holding the same seal. Redirecting either branch to closing fails its own assertion. N4b and N4c only guard admission. |
| Capture and closing settings; restore | During capture, settings are unserved. On closing entry the pending request is drained unserved; new settings requests are also unserved. An authoritative restore with no report reopens. Servicing capture or closing requests as frozen, omitting the drain, and keeping the restored Review closed fail separately. Existing settings-prefix tests cover busy bypass and freezing text or successful absence versus retrying an unreadable load. |
| Linger and clock | A final launch take selects the short linger from the take, an absent take re-arms, and a root LAUNCH leaves the timer alone. Suppressing take re-entry fails the short-linger assertion. Retiming a start-only change fails the unchanged drain-boundary assertion. The sleep-skew test covers the wall-clock reclassification path separately; see [matched clock replay](w2-a-review-observable-edges.md#fractional-and-out-of-range-clock-anchors). |
| Custody | The uncertain-wake guard sees no duplicate submission across sweeps, then admits the original ID on matching host history. Removing the uncertain branch on missing evidence fails the no-send assertion. The prior-boot guard separately disproves a veto based on the stored PID. The actual custody initializer, resume, owner-guarded abandonment and admission update are the ledger's witnesses, not the general custody heading. |

The packet at the directory named by `$TMPDIR/opencode/sem-nonkey-proof-correction.path` retains exact source pins, replay drivers, positive and negative logs, and fingerprint readback. The original 130 W2-a resolution IDs remain unique. The separate selector-supplier entry discharges the old Bureau `statePaths` comment at the Review leaf-path implementation—required by the actual 41c546f composition, not a KEY change.
