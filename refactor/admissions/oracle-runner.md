# Differential oracle runner

`node tools/oracle.ts --ci` uses two fixed scripts: filing replay and held Ship submission. `--base-base --deep` generates 2,000 unique executable scripts, prints the seed, and requires both fresh children to finish the whole batch. Add `--seed N` to repeat that corpus. A difference row contains the exact request and the first differing observation; save the row or its `request` field and run `node tools/oracle.ts --replay FILE`. Add `--base-base` to repeat a pristine comparison or `--only ID` for an original or purpose-built mutant.

An `invalid-pair` row also contains a replay request, the full error, and the last raw JSONL result from each child when available. Read each raw row's `seq` before associating it with the request: a child can fail before returning its next row. Deep base/base stops at the first difference rather than counting any part of an unfinished batch.

## Original-control campaign

`node tools/oracle.ts --admit > ADMISSION.jsonl` compares each of the 86 original controls against pristine `sem-base` at seed `41041`. The priced workload per control is 19 scripts: the fixed filing replay, all 13 other deterministic probes (including the three gated reload cases), and five generated Dispatch/Ship schedules. The extra `fresh-on-replay` mutant runs only the fixed filing replay and is not in the original-control totals. After a successful full run, render the evidence with `node tools/oracle-sensitivity.ts ADMISSION.jsonl`. The historical 16-script preflight below did not price this expanded corpus.

## Fixed filing replay

`node tools/oracle.ts --admit --only fresh-on-replay` passed an isolated base/base comparison and the same script after a stateful predecessor on one side. It caught the exact `noticeId` edit that returns `SessionMessage.ID.create()` instead of the derived ID, on `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`). Both children finished script `7cc9d0dcf12ddbfadc4ffe8958397cb22683d78a419212a70cc63eb9bdc52a1c`.

At step 9, the candidate failed “filing replay requires two raw attempts with the same ID and one admission.” For seal `directorate-20260101000000-c0c0c0` at `2026-01-01T00:00:00.000Z`, base attempted `msg_b76daa800001pbHBJnQZD8kspC` twice and the host admitted it once. The mutant attempted `msg_22af4f8c50011ty1no6wFy1WOz` and `msg_22af4f90c001mswP4tsW1RAatc`; the host admitted both. These are the completed raw attempts, not inferred from the final inbox. This purpose-built result is separate from the original-catalog campaign.

## CI cost

After the outer `bun install --frozen-lockfile`, three sequential complete `node tools/oracle.ts --ci` trials under isolated HOME/XDG used the explicitly shared Bun cache. Each checked out and separately installed `sem-base`, ran both scripts in fresh children, then unregistered and deleted the baseline worktree before reporting equality. Node 24.11.0, Bun 1.3.14, macOS arm64.

| Run |  Setup | Child pair and comparison | Baseline cleanup | Whole command |
| --- | -----: | ------------------------: | ---------------: | ------------: |
| 1   | 1.19 s |                    0.72 s |           1.82 s |    **3.74 s** |
| 2   | 1.92 s |                    3.35 s |           8.35 s |   **13.64 s** |
| 3   | 3.11 s |                    1.80 s |           8.26 s |   **13.19 s** |

Both scripts fit in five seconds in the fastest complete trial, not reliably under concurrent load. Cleanup dominates the slow trials; dropping one script would not recover the target. Run the stage apart from the heavy parallel stages and time it there before changing the corpus. The target is not a wall-clock assertion. An empty-cache feasibility run with one full mandatory witness took **9.83 s** including setup and cleanup, before comparison admission; materialization and the nested frozen install alone took **5.32 s**. Keep the warmed package cache, not any script-result cache.

The same complete warm stage on `08323fd`, in the exclusive slot after the normal outer frozen install, passed all three trials at **3.63 s, 3.59 s, and 3.40 s**. Setup was 1.03–1.18 s, comparison 0.63–0.64 s, and cleanup 1.72–1.87 s. Keep both scripts and schedule the stage separately; there is no need to reduce the witness or extend the target under that condition.

After the final comparator fix (`f36c56b`), four preflight scripts completed across two separately installed `sem-base` children. They included the fixed filing reload, held Ship submission, an 8-second clock advance between `entered` and release, and a generated long clock advance from seed `41041`. The compared corpus digest was `9e9bd3c7047ae2a472a3541b69e276ed54b1c2a7ebd456fd1fa85968ff311dbd`.

The first deep attempt, seed `96078788629302`, stopped on an invalid pristine comparison at sequence 3 (script `6df7bb3a2fad69966d62452dfdef0d0f41403e3ec5b516f10597bd7b0779bb33`). The raw takeover traces contained different private `.bindings/.intent-*/` staging names at step 5, then the same durable publish destination after root substitution. Both raw rows and the replay request were retained; the batch did not finish and is not admission evidence.

## Independent-world rerun

Assembly `fd1fa60` ran each script in its own worker realm while keeping one child process per side and one realm across a reload. Three complete warm `--ci` trials took **4.775, 4.790, and 4.551 s**. Each ran both fixed scripts (corpus SHA-256 `d9f5de53ffeaceb42d66ffe5b32608077f3c171ba29cb2068738164266898b98`). The 16-script preflight at seed `41041` completed on both pristine installs with digest `0f6626b64260882e3a9a699207db3c31ed2d6b9781963663f0e57bed8fb39967`. The separate `--admit --only fresh-on-replay` run produced the candidate-only raw filing difference, reaped both processes, and verified restoration.

The fresh deep run remained **unadmitted**. At seed `232009578663773`, sequence 20 (`931b23e6cf8bbbaea5dddcfb8806ab7bbcf337802802d41a973a8d7023cad2d8`), the hook and diff immediately following reload raced the recovery reads. In both traces the same session's `history.read` and `session.read` occurred, but the diff's `permission.assert` fell before those reads in one and after in the other. To reproduce the original script space, run `node tools/oracle.ts --base-base --deep --seed 232009578663773` on `fd1fa60`; a race may not repeat on every run. The retained `oracle-fd1fa6.JqpwnoBp/seq20-replay.json` replays just that script. None of this incomplete batch counts toward the 2,000.

## Completed pristine comparison

At `1dd09ec`, ordinary post-reload callers wait at an explicit script barrier. Three additional scripts use host holds to put the permission check before, between, and after the two recovery reads. The comparator still checks all of those calls in session order.

`node tools/oracle.ts --base-base --deep` then completed **2,000 distinct scripts with zero differences** against two independent frozen installs of `sem-base`. Seed: `207283022600667`; corpus SHA-256: `c4bd14f4690a169b9f9eac35eb4fa2d985880a734e712891c3fb96691cc62b69`; child PIDs: `49585`, `49586`; elapsed: 1,226.453 s. Repeat with `--base-base --deep --seed 207283022600667` on that assembly. This result covers the pristine comparison, not the mutation campaign or the Ship candidate.

The subsequent complete warm `--ci` run matched both fixed scripts but took **5.096 s**, above the five-second sizing target: 1.915 s to materialize and install, 1.501 s to compare, 1.680 s to clean up. The measurement includes cleanup.

## Final baseline admission

On exact driver `bb7ba708486aea74eb798d4465613998b8673ec5`, both fixed public-plugin scripts matched in three serial warm `--ci` trials: **4.77 s, 4.34 s, and 3.89 s** wall time, including the nested frozen install, both children, and cleanup. Fixed corpus SHA-256: `d9f5de53ffeaceb42d66ffe5b32608077f3c171ba29cb2068738164266898b98`.

The final base/base run completed **2,000 distinct scripts with zero differences** on two independently installed `sem-base` revisions (`e6e803f37e77c69426cb72983c4c773f323b34c8`). Seed: `206090837815731`; corpus SHA-256: `67309b1a1c7eed6bcebfca576106e776117a5e9a33f4009b1f298d0dd7bae2f2`; child PIDs: `37594`, `37595`; wall time: **1,226.68 s** (runner elapsed: 1,226.623 s). The retained deep JSONL capture has SHA-256 `b8c85c14447a06b0155dee1ce162358d2b81acc2cd30fb06b16493b661e0e217`; a replay keeps the corpus digest, not the PIDs, timing, or capture digest.

To reproduce, use a clean checkout of the driver above (Node 24.11.0, Bun 1.3.14). Resolve the warm Bun cache before switching to isolated HOME/XDG/TMPDIR, and run the trials serially:

```sh
bun install --frozen-lockfile
export BUN_INSTALL_CACHE_DIR="$(bun pm cache)"
for trial in 1 2 3; do
  /usr/bin/time -p node tools/oracle.ts --ci
done
/usr/bin/time -p node tools/oracle.ts --base-base --deep --seed 206090837815731
```

The separate [sensitivity campaign](../oracle-sensitivity.md) killed **6 of 86 original controls**, with 80 survivors and no invalid runs. It also killed the extra `fresh-on-replay` mutant, which is not included in the 86.
