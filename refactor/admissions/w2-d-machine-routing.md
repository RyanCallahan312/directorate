# Ship machine routing admission

`e4aea218b5cceb3d84ba7f081aefc32197e3f38c` is the held-work baseline for this comparison. `bcb66b6da9bfa85329f40b1f335d32677ab27324` is the switched source (tree `1b5bbec4417b412feab266ae6a3f2c253cf21c3f`). The 19 invocation keys and five action outcomes are unchanged. Internal intent matching does not call a decoder or validate invoke input again.

## Equivalence (§4.5)

The two archived module graphs share the lane's frozen dependencies. The comparison exposes the exact candidate routing callback through a test-only Node module hook. Each of 400 fixed-seed draws (`w2-d-typed-intent`) supplies 25 correlated transitions. The comparison checks the complete transition: target, exact input including optional presence, context, and proposed write. It also compares the unchanged command-reading outcomes. A single-site swap from live attribution to prior proof failed at `terminalAttribution`; the real callback's target was not changed on disk. This was a retrospective comparison across separate pins, not a temporary comparison committed ahead of the switch.

The separate resting comparison uses 1,250 draws and exercises each of the eight resting dispositions per draw (`w2-d-resting`). Its wake-as-executing mutant fails the comparison. The single-property run and the mutant use the correlated generator, not the earlier uncorrelated trial. See [reconciliation](w2-d-reconciliation.md) for the separate 10,000 host-observation comparisons and [clock routing](w2-d-clock-routing.md) for the three timestamp witnesses and original-base mutants.

| Lane-local receipt (`.turbo/w2-d/`) | SHA-256 |
| --- | --- |
| `job-intent-equivalence.mjs` | `fa74f2aaeb5bd6c2625420d78a95f38c62e28fe760cd4cd19ce941978ba2ba71` |
| `job-intent-equivalence-green.log` | `e71dc367dfd66c5276a21679939cfe80f54c765544105dd3b9ebe01e0a6c8395` |
| `job-intent-equivalence-attribution-red.log` | `62c170386b3f01f6b9792a0a08be02f4d0848e7944a81f84aa04cade5c01a2d1` |
| `resting-correlated-green.log` | `60bf1d855db8664df054682c2e4d0b2da347ccc9c65996712ad658496f2f7700` |
| `resting-correlated-wake-red.log` | `909c55b36a14488a6fc0824ce5c555b7a90133076650a7e30afd26b8cf10667e` |

## Checked-command witness (§4.0)

`9b3e0282cf9d043faf04aaa4a8cc655c79a3bede` submits `resume` with agent evidence on a paused Ship whose exact pending input is found by inquiry. It verifies the numbered inquiry write does not answer the original command, then checks a correlated `ShipElsewhere` refusal and that the held job clears. It also observes entry into `deciding`, so the wrong route fails an assertion rather than timing out. On untouched `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`, tree `628320b061c9ac71bf32e2bc54eae70c97af4822`), the adapted test uses legacy imports, finite number fixtures, and the original job projection (overlay SHA-256 `1cd755e69455648c2cceea46d9f7880b78b6cae0380d6745b5b250d5c7de9341`). Both real implementations pass. Independently replacing the loaded agent evidence with `false` in each implementation produces `deciding` instead of `refused`. Raw receipts: `held-command-green.log`, `held-command-sem-base-green.log`, `held-command-sem-base-red.log`, and `held-command-candidate-red.log`.

## Paired dependencies

The machine delta over `6faf33c` and the capability delta `6faf33c..26a513d` are path-disjoint. In the paired probe, the original automatic-submission reload test failed at `ship-actor.test.ts:310` with `handled` instead of `pending`; that exact assertion also failed on unmodified `26a513d`. The capability pin also needs chart 11's `attachSealLogic` citation and the donor's disposition for `A1-f4c45dca2227e650` in `effect/probed.ts` (an identical original actor comment was resolved as `A1-a0f772dfee1ca159`). No shared test, effect, stop or drain logic was changed to obtain a green report.
