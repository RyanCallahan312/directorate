**Pass — 136/148 (91.9%).** The integer threshold is **134/148**. Each key bullet was scored pass or miss. I credited semantic equivalents and facts stated elsewhere in the baseline. Only the three supplied Markdown files were used.

### Per-question totals

|   Q | Score |   Q | Score |
| --: | ----: | --: | ----: |
|   1 |   8/8 |  12 |   6/7 |
|   2 |   7/7 |  13 |   6/6 |
|   3 |   8/8 |  14 |   6/7 |
|   4 |   7/7 |  15 |   6/7 |
|   5 |   4/6 |  16 |   6/7 |
|   6 |   6/6 |  17 |   9/9 |
|   7 |   5/6 |  18 |   4/5 |
|   8 |   7/7 |  19 |   7/7 |
|   9 |   5/5 |  20 |   4/5 |
|  10 |   6/6 |  21 |   7/7 |
|  11 |   5/6 |  22 |   7/9 |

### Missed facts

Indices are `question.fact`, with the global key index in parentheses.

| Fact | Rationale |
| --- | --- |
| **5.1** (31) | Describes marker-based recovery but omits that the reads are bounded. |
| **5.4** (34) | Identifies the custody conflict and skipped retirement but does not establish that the intent is retained. |
| **7.5** (47) | Separates the Binding latch from the START waiter and describes cleanup, but omits lazy latch creation. |
| **11.1** (67) | Describes registration and execution but credits Binding with preparation without identifying Lifecycle as the producer of the ID and deferred attempt. |
| **12.7** (79) | Gives callback-before-`settled` ordering but omits that the callback receives an outcome even if the body never ran. |
| **14.5** (90) | Says `WINDOW_CHANGED` follows restoration or a deadline move without distinguishing successful unreported open restore and the ordinary-work paths that raise it. |
| **15.6** (98) | Mentions the recovered-notice callback but omits that replay reuses the same derived notice ID. |
| **16.4** (103) | Says reconciliation does not wait for settlement but omits that the direct local send may wait for receipt. |
| **18.2** (117) | Describes the committed read and `attend` guard but omits that `sealFor` binds the participating session through the read path. |
| **20.5** (132) | Describes local origins and other claimed seals but omits that those other seals can be reported. |
| **22.1** (140) | Places the ID and Window outside the fresh retry but does not establish the same retry boundary for recheck. |
| **22.9** (148) | Covers moved evidence and live dependencies but omits affected missing dependencies as a reason to reopen a carried entry. |

### Question ambiguities

- **Q11:** “Final outcomes” could mean actor termination outcomes or job results. The key means actor termination outcomes; the baseline discusses both.
- **Q12 and Q15:** The prompts do not explicitly ask about the callback when a posted body never runs or notice-ID reuse on replay. Both are independently scored in the key.
- **Q16:** “Whose call waits” does not specify the milestone. Receipt, startup adoption, and settlement are distinct.
- **Q22:** “Across a retry” does not explicitly say it applies to both fresh and recheck, although the key requires both.

No source verification or repository changes were made.
