# Package baseline · sem-base · rubric 6be34b9

**14/15 — passes the 90% threshold.** Integer check: `14 × 100 = 1400 ≥ 15 × 90 = 1350`; 14 is the minimum passing score.

| Fact | Score | Evidence |
| --- | --: | --- |
| 1.1 | 1 | Plugin installs `ctx` as `Host` in the layer. |
| 1.2 | 1 | Plugin scope owns the services; the layer result goes to `register`. |
| 2.1 | 1 | `reviewTools` receives `report.autoReport` from `registerReport()`. |
| 2.2 | 1 | `reviewTools` receives `ship.sealed` from `registerShip()`. |
| 3.1 | 1 | `host.command.transform` adds export → review → ship. |
| 3.2 | 1 | The `tools` callback builds one ordered list. |
| 3.3 | 1 | `host.tool.transform` registers the resulting `toolList` separately. |
| 4.1 | 1 | Boot includes `bureau.boot`. |
| 4.2 | 1 | Boot includes `ship.adopt`. |
| 4.3 | 0 | Names `seal.recover` but does not identify `reviewTools` as its source. |
| 4.4 | 1 | Boot includes `store.gc()`. |
| 4.5 | 1 | Initial gap runs `bureau.gap` alone; resubscription adds `ship.gap`. |
| 5.1 | 1 | Decodes the event’s session ID and calls `ship.reconcile`. |
| 5.2 | 1 | No reconciliation when the session ID is missing or invalid. |
| 5.3 | 1 | Resolves affected seals and reconciles each. |

For 1.2, “resulting services” was credited as the built service context. No other misses or ambiguities. Only the three supplied files were used.
