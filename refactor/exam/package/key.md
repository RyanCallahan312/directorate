# Package composition: scoring key

One point per numbered fact in each row; 14 points total. Evidence is relative to `packages/opencode-directorate/src/index.ts` at `sem-base`. A rename or move is immaterial.

| Question | Facts | Evidence |
| --- | --- | --- |
| 1 | (1) The plugin provides `ctx` as `Host` to the Layer. (2) Services are built in the activation's plugin scope and passed as a context to registration. | 203–219 |
| 2 | (1) `registerReport` returns the unattended filing operation. (2) `registerShip` returns the `sealed` operation for the new seal; both are passed into `reviewTools`. | 80–87 |
| 3 | (1) The root command transform adds export, review, then ship. (2) Tool contributors populate one ordered catalog/list. (3) The resulting list is registered in a separate host tool transform. | 89–106 |
| 4 | (1) Boot includes `bureau.boot` and (2) `ship.adopt`. (3) It includes binding recovery and records GC. (4) The first gap runs Review's gap alone; a resubscription also runs Ship's gap. | 131–144 |
| 5 | (1) For Ship, decode the event's named session and reconcile it. (2) Without that session, do nothing. (3) For Review, resolve the affected seals and reconcile each. | 163–177 |
