# P-REQUEST: leading scope and bare caller mode

Baseline `e6e803f37e77c69426cb72983c4c773f323b34c8` (`sem-base`). Candidate parent `751c64cbab4bc9916256eea035f1694ceb217ee5`. The baseline `request.ts` is identical to the candidate parent.

The six owned request tests passed against the untouched baseline source archived with its installed dependencies (`$TMPDIR/opencode/w2-a-request-baseline.log`), then against the candidate. Three purpose-built negatives were loaded one at a time in the **baseline** process with Node `registerHooks`; each failed its named assertion:

| Mutation | Discriminator | Log (`$TMPDIR/opencode/`) |
| --- | --- | --- |
| Permit scope anywhere rather than only at the start | Embedded `--scope` stays in the verbatim body and selects no scope | `w2-a-request-red-nonleading-scope.log` |
| Always start with configured defaults | Bare Review includes the question instruction while bare Ship does not | `w2-a-request-red-bare-review-defaults.log` |
| Make the consuming recheck parser case-insensitive | Uppercase is recognized by detection, not consumed by parsing | `w2-a-request-red-insensitive-parser.log` |

A same-process comparison of the archived and candidate modules used 10,000 distinct generated requests plus six boundary cases. Parse results and exact emitted prompt text in both bare modes agreed (`$TMPDIR/opencode/w2-a-request-equivalence.log`). No host, configuration, or stored codec changed.
