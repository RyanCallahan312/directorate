# Semantic refactor: acceptance

Final verification of `sem-base..sem/integration`, all of it on the candidate `e37bb4f2d180c8d89643c3e0a060040da45889f8`. The one later commit adds only this record.

| Check | Result |
| --- | --- |
| `bun run ci` | exit 0: 1,158 package tests and 105 tool tests passed; 97 negative controls caught, baseline green; atlas and Layout byte-identical when regenerated |
| `bun run ci:stress` | 7/7 passes (5 at 10 workers, 2 at 18), 1,158 tests each, exit 0 |
| `bun run ci:deep` | `equal`: 2,000 whole-plugin scripts against `sem-base` (`e6e803f3`), seed `103233682402791`, corpus SHA-256 `4592709ec35865a87c68756c1ed6d4b08d2610546bf9e9d89473a3f194d6dcd5`, clean candidate tree |
| Stored contracts | `test/stored/**`, including `surface.json`, identical to `sem-base` |
| Cold-read exam | every slice passes, 856/872 ([results](cold-read-results.md)) |
| Directorate self-review | no confirmed issues (below) |

Replay the deep corpus with `bun run ci:deep --seed 103233682402791`.

## Self-review

The Directorate reviewed itself in full mode with a three-seat panel: `gemini-4-neon#high`, `gpt-6.2-sol#high`, and `opus#medium`.

- **Seal `directorate-20261203075540-e7b98c`**, over `sem-base..0781f9d4`:
  - One Minor finding was verified: the frozen-surface test no longer caught a repeated tool, command, or RPC registration. `d35e5ea4` fixed it; new control S1 was not caught before the fix and is caught after it.
  - Seven Auditors compared the Pump, process tables, lease, binding, Station, dispatch settlement, records, and the review actor against `sem-base` and found parity.
- **Seal `directorate-20261203081105-f52d2c`**, over `sem-base..d35e5ea4`:
  - **No confirmed issues.** The earlier finding no longer appears.
  - Eight Auditors compared Ship, the review door, observation, lifecycle and machine, seal capture, the Pump machine, Station, lease, and journal against `sem-base`. They found no behaviour difference; the one candidate they raised was refuted.

Both Directives are **partial** by the coverage gate. Under the configured 15-minute budget, the gate counts only diff regions read through `directorate_diff`: 61 and 6 of 1,907. The Auditors' comparisons against `sem-base` used direct reads, which the gate does not count.

The last stress run on `d35e5ea4` surfaced one wall-clock flake in a new characterisation test. `e37bb4f2` fixed the assertion and checked it against a mutant. The runs above are on that commit.
