# Foundation exit: starting point for Wave 1

All seven Wave 1 worktrees started at **`3c9d778535aae2767f119ee3c96febd726b2ff23`**, tree `9e0e1479b7cbf21f2e31b378a4ebc1293b9afaa1`. The checks below ran serially on that clean checkout with `SEM_LANE` unset, Node 24.11.0, and Bun 1.3.14.

| Check | Completed result |
| --- | --- |
| `bun run ci` | 839 package tests, 172 tooling tests, and 95 caught controls with all guards first passing unmutated. CI's two-script oracle took 3.82 s. |
| `bun run ci:stress` | 839 passed on each of seven runs: five at 10 workers and two at 18. No failed, cancelled, or skipped tests. |
| `bun run ci:deep --seed 277366246940562` | 2,000 distinct completed scripts matched `sem-base`. Regenerating the corpus from the seed reproduced SHA-256 `46dc5ca54f25eeabca12bda67b93b2ab0975ee0e99429503c5d8e6a34923ee1f`. The original processes were `51138` and `51139`; elapsed 1,264.708 s. |
| [Two-way stored contracts](wire.md) | 6/6 tests against `sem-base`; 37/37 including release goldens against `v0.2.0`. |
| [Live mixed-revision reload](overlap.md) | Both activation orders passed against `sem-base`; 5/5 including the release suite's harness checks against `v0.2.0`. |
| Manifest, Layout, and ledger | All checks passed. Of 2,053 baseline comment blocks, 16 auto-cleared, one resolved, and 2,036 remain for the lanes. |

`sem-base` is commit `e6e803f37e77c69426cb72983c4c773f323b34c8`; the annotated `v0.2.0` tag peels to commit `ff2190bdf5189834d6af1d19fa6004d1a1a99117`. The full `test/stored` fixture tree (`b029128b0641f2fba867e630b60c850c8ce3fd4b`) and its host surface (`609abaa5e1d3e3d9a5e1c7e79f740833edb22892`) are identical to `sem-base`.

The shared kernel landed at `a248407`, followed by Station's tables (`59bfb2f`), Mailroom's hook deadline and Pump protocol (`44480b7`), the Review observer (`6b57f46`), and Binding's summaries and intent (`eb23cc4`). The [malformed host epoch repair](kernel-host-epochs.md) restores the baseline writer release and tap recovery. Its merge includes the measured table and machine reductions. The Ship jobs/decisions transfer remains with the Ship lanes: moving its 28 comments intact in foundation would have exceeded the machine owner's G1 budget. No allowance was transferred.

Starting promises, summed across owners: G1–G8 **2393, 28, 87, 0, 1, 21, 12, 19**; L1–L4 **26, 78, 21, 7**. The [cross-key reconciliation observation](reconcile-key.md) remains required. Wave and final acceptance checks are separate.

Original scratch evidence: `foundation-exit-3c9d778.I6RXju`. The deep JSONL SHA-256 is `a5c9431efcc14b0aac73fb133eee63b0d8f136320d492b514f5f540341c1c520`; the digest of the full command/log/status checksum manifest is `34782e42d9d5245b6511ea4e450b888586fd3b42a3650ac0ad322688ebbeeb3f`.
