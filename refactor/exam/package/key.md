# Package composition: scoring key

One point per numbered fact in each row; 15 points total. Evidence is relative to `packages/opencode-directorate/src/index.ts` at `sem-base`. A rename or move is immaterial.

| Question | Facts | Evidence |
| --- | --- | --- |
| 1 | (1) The plugin provides `ctx` as `Host` to the Layer. (2) Services are built in the activation's plugin scope and passed as a context to registration. | 203–219 |
| 2 | (1) The first capability is `report.autoReport` from `registerReport`. (2) The second is `ship.sealed` from `registerShip`; both are passed into `reviewTools`. | 80–87 |
| 3 | (1) The root command transform adds export, review, then ship. (2) The contributors build one ordered `toolList` using `tools`. (3) The resulting list is registered in a separate host tool transform. | 89–106 |
| 4 | Boot includes (1) `bureau.boot`, (2) `ship.adopt`, (3) `seal.recover` from `reviewTools`, and (4) `store.gc()`. (5) The first gap runs Review's gap alone; a resubscription also runs Ship's gap. | 131–144 |
| 5 | (1) For Ship, decode the event's named session and reconcile it. (2) Without that session, do nothing. (3) For Review, resolve the affected seals and reconcile each. | 163–177 |
