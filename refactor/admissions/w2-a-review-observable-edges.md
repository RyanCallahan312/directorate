# Observable Review clock and origin edges

`sem-base` remains the authority for both cases. The positive archived source and the held-model candidate both passed two deterministic Effect TestClock probes, with held invokes isolating the window/linger region from freshness I/O.

| Observable | Baseline and candidate | Matched negative on the baseline |
| --- | --- | --- |
| W2a-O1: same deadline, new start | A committed new start changes the Window's own drain classification, but the existing scheduled boundary still fires. | Reschedule for a changed start as well as a changed deadline → missing drain at the old boundary. |
| W2a-O2: closing linger | LAUNCH leaves the current closing-idle timer alone; TAKE_ORIGIN re-enters even for an absent call. | Retiming for LAUNCH keeps the writer alive at the original deadline; removing take re-entry stops it too soon. |

Logs: `$TMPDIR/opencode/w2-a-observable-{baseline,probes}.log` and `w2-a-observable-red-*.log`. No change to either behavior is proposed.

## Fractional and out-of-range clock anchors

The same replay ran `reviewMachine` with held freshness I/O on `sem-base` (`e6e803f37e77c69426cb72983c4c773f323b34c8`), `51fdf0d7ac0ddac204bb04335938655743266d7a`, and the W2-a split (`41c546f216c4767a1b2109526a5b57b0f8d8e8eb`, with only proof/test changes afterward). All three emitted identical results. The Window endpoints are `DateTime` instants; only the machine's clock anchors and freshness samples are numeric epochs, as in production.

| Machine input or event | Both original machines and the split |
| --- | --- |
| Window `0 .. 1_800_003`, arming at `0` | `normal`, anchor `0`; scheduled drain fires at `1_440_002.4`, leaf `drain`, anchor `1_440_002.4`. |
| Start at `1_440_002`, `1_440_002.4`, or `1_440_003` | Respectively `normal`, `normal`, `drain`. `DateTime.makeUnsafe(1_440_002.4)` projects to `1_440_002`; the numeric anchor itself remains `1_440_002.4`. |
| A refresh of the wall-clock sample to `1_440_003` at the next watch after the timed drain | The timed leaf was already `drain`, but comparing the projected old anchor against the new anchor changes the classification. Freshness raises `CLOCK_SYNC`; leaf remains `drain`, anchor becomes `1_440_003`. |
| Start at `-8_640_000_000_000_001` | Finite input passes the machine input shape; before grace it reaches `DateTime.makeUnsafe` and actor initialization defects with `Invalid date`. |

See [W2a-O4](../observable.md) for the coordinator request. This is an observed inherited edge, not a monotonicity property or authorization to change the classifier. The `clock-replay.mjs` driver and all three byte-pinned JSON observations are retained with the proof packet at the directory named by `$TMPDIR/opencode/sem-nonkey-proof-correction.path`.
