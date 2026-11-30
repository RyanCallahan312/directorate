# Review cold-read scoring key

Each bullet is one independently scored fact: 148 possible, 134 to pass. Credit semantic equivalents; a citation or a state name alone does not earn a point. References are to the `sem-base` TypeScript under `packages/opencode-directorate/src/workflow/review/`. Do not require the implementation of any imported capability.

## 1. Ingress

- `/directorate-review` submits a host session prompt asking the session’s agent to arrange Liaison work; it does not start capture itself. (`command.ts:9–51`)
- A bare ordinary slash request asks for setup choices rather than immediately taking defaults. (`command.ts:43–46`; `request.ts:61–69,130–156`)
- The slash path rejects an unusable leading scope before submitting the prompt. (`command.ts:43–46`; `request.ts:72,113–127`)
- The slash path rejects a malformed `--recheck=…` before submitting the prompt. (`command.ts:13–27`; `request.ts:74–92`)
- `directorate_seal` delegates an accepted request to that session’s Binding. (`tools.ts:42–70`)
- The seal tool rejects scope plus target without resume. (`tools.ts:49–54`)
- Recheck rejects any defined fixed option, even a defined `false` panel value. (`tools.ts:18–27,56–64`)
- `directorate_refresh` validates the seal ID and calls the Bureau with an owner-only tool call. (`tools.ts:72–86`)

## 2. Binding admission

- Binding’s Office uses the session as the writer/serialization key. (`binding.ts:1579–1598,1659–1666`)
- Idle and conflict can accept START. (`binding.ts:1462–1493`)
- Recovery, change steps and clearing are busy. (`binding.ts:1325–1459,1495–1524`)
- The accepted ID is an admission receipt retained after settlement. (`binding.ts:1245–1252,1468–1493,1579–1587`)
- The serving ID identifies the current live request for cancellation and settlement. (`binding.ts:1227–1262,1317–1321`)
- Binding sends success through the START channel from finish and sends typed step failures through the same reply capability. (`binding.ts:482–489,1029–1032,1330–1342,1567–1576`)
- Idle or conflict with no further work releases after its idle delay. (`binding.ts:1225,1462–1493,1526–1527`)

## 3. Binding change

- Validation checks the recheck target before considering abandonment of the prior review. (`binding.ts:506–547`)
- A different active prior requires abandonment and ownership. (`binding.ts:531–555`)
- Reservation assigns a new ID for fresh/recheck or reuses the named resume ID. (`binding.ts:566–585`)
- Fresh and recheck are committed by the proposed seal’s Review actor, not by Binding. (`binding.ts:638–659,722–749`; `bureau.ts:955–1017`)
- Resume/takeover commits through the named seal’s Review door. (`binding.ts:665–705`)
- With no explicit budget, only a different owner taking over in drain or lockdown gets a restarted clock. (`binding.ts:680–698`)
- An explicit resume budget replaces the clock regardless of that automatic restart test. (`binding.ts:690–701`)
- Retirement requests unattended filing only after publication and only when the prior still exists, is unreported and belongs to this session. (`binding.ts:821–851,1373–1416`)

## 4. Binding intent

- The flat v1 intent is per session under the state root’s `.bindings`; it records the proposal, prior/custody evidence when applicable, link plan and optional Location key. (`binding.ts:274–323`)
- The store publishes an intent by writing a private temporary sibling and renaming it. (`binding.ts:349–363`)
- Replacement or resume reserves an intent before changing a review; plain fresh need not write one at reservation. (`binding.ts:566–611`)
- Retirement failure keeps the intent and does not proceed to mark/link in that attempt. (`binding.ts:1404–1416`)
- If marking fails, link is still attempted and finish best-effort keeps or creates marker repair with link disabled. (`binding.ts:997–1027,1347–1367`)
- Link error still advances to finish. (`binding.ts:1347–1353`)
- Successful marking lets finish attempt intent removal before replying. (`binding.ts:997–1033`)

## 5. Binding restart

- With no readable intent, bounded reads use the marker to rebuild an owned open hint or schedule a known reported marker for clear. (`binding.ts:1059–1148,1498–1520`)
- An unloadable non-takeover proposal is not recaptured; its directory is deleted only if no `commit.json` exists. (`binding.ts:1151–1179`)
- A missing takeover proposal or one now owned elsewhere causes intent removal. (`binding.ts:1159–1165`)
- Changed ownership of the still-unreported prior causes conflict and leaves the intent for that attempt. (`binding.ts:1180–1200,1498–1510`)
- Otherwise recovery uses the stored proposal and resumes at retirement. (`binding.ts:1190–1200,1498–1518`)
- Recovered work has no live START reply target. (`binding.ts:1227–1242,1498–1518,1567–1576`)

## 6. Boot repair and lost answers

- Boot repair uses exact recorded Location key equality when the intent carries one. (`binding.ts:1608–1616`)
- For a legacy untagged intent, either loadable named review can qualify by the Bureau’s home rule. (`binding.ts:1618–1631`; `bureau.ts:1750–1759`)
- Boot filters before waiting for each qualifying Binding; on-demand hydration reads by session without the boot filter. (`binding.ts:1119–1152,1600–1606,1633–1658`)
- After typed open/take failure, Binding checks authoritative stored ownership of the proposal, not the prior reply. (`binding.ts:764–811`)
- For resume the recovered proposal also needs `resumedAt` at or after the step began. (`binding.ts:764–791`)
- Confirmed publication continues with a fallback summary; without it, Binding clears the intent and propagates the original failure. (`binding.ts:764–815`)

## 7. Binding cancellation

- A matching cancel trips the serving START’s cooperative latch; other IDs do nothing. (`binding.ts:1317–1321`)
- The latch can stop Binding preflight work and a fresh capture attempt before pair commit, but does not tear the pair after commit starts. (`binding.ts:406–432,592–611,638–659`; `bureau.ts:964–1008`)
- Resume uses its own Review door ask, not the fresh capture’s race with the Binding latch. (`binding.ts:638–705`)
- If publication won, caller cancellation alone does not suppress retirement and finishing. (`binding.ts:794–851,1330–1416`)
- The Binding latch is created lazily and released at normal START settlement, separately from the reply waiter associated with the Office ask. (`binding.ts:378–432,1256–1262,1325–1434,1567–1590,1659–1666`)
- Review borrows the Deferred under its own capture request ID and cleans up that index independently. (`bureau.ts:955–966,996–1005,1017–1044`)

## 8. Markers and wait direction

- The session’s Binding serializes host marker writes using the Bureau’s raw marker port. (`binding.ts:863–939,1579–1598`; `bureau.ts:1864–1874`)
- Binding establishes/moves the process binding before putting the marker. (`binding.ts:873–905`)
- Marker clear and routing hint drop are conditional on the old seal ID passed to their respective capabilities. (`binding.ts:878–890,911–939`; `bureau.ts:1709–1728`)
- `CLEAR_MARKER_IF` queues in arrival order; clearing processes a captured batch when available. (`binding.ts:911–939,1310–1316,1439–1493`)
- YIELD during a clear marks release without restarting the current batch; completion releases rather than admitting another change. (`binding.ts:1439–1459`)
- Review close discards the detached marker tell’s fiber, so retirement can complete even while that Binding waits on Review; awaiting the tell or joining the fiber would add the reverse wait. (`binding.ts:821–848,1558–1565`; `bureau.ts:1717–1728`)
- Before the Binding adapter is installed, close uses its raw conditional marker clear. (`bureau.ts:437–438,1717–1728,1869–1874`)

## 9. Ship handoff

- Live recheck calls the injected `sealed` capability without a kickoff ID. (`binding.ts:975–980`)
- Live non-resume kickoff with a valid Ship ID supplies the ID and scope; ordinary fresh or resume does not notify. (`binding.ts:982–988`; `ship-link.ts:7–15`)
- Recovered changes use the stored link plan, and Binding waits on the selected `sealed` invocation, not a direct seal write. (`binding.ts:943–973`)
- `shipStamp` asks the Review door as the ShipLink writer; if no link exists it builds the linked seal. (`lifecycle.ts:543–554`; `ship-link.ts:17–18`)
- A stamp that finds an existing link returns that owner without replacement. (`lifecycle.ts:543–554`)

## 10. Review composition

- One activation Bureau builds the Office and assembles the live Sessions and ActiveSeal views over it. (`bureau.ts:713–788,1702–1748,1779–1792,1898–1922`)
- Hydration obtains the assembled live Sessions, whose readiness is completed after construction. (`bureau.ts:673–676,719–751,1702–1748`)
- Review Desk connects actor effects to the activation’s queued bodies, cancellation, filing/refresh, settings replies and load cutoff. (`bureau.ts:684–711`; `logic.ts:130–156`)
- Queued bodies are activation-local, keyed by request; capture has a separate seal-to-request reservation consumed by hydration. (`bureau.ts:439–446,704–710,719–728,1017–1044`)
- The actor’s take removes the queued body; cleanup removes leftovers rather than replaying taken work. (`bureau.ts:704–710,823–839,874–914,1032–1044`)
- Cancellation latches have their own request table, distinct from reply channels; taken door jobs keep their latch until work ends. (`bureau.ts:439–463,476–482,815–839`)

## 11. Capture and Review startup

- Lifecycle returns an ID and deferred attempt; Bureau registers it for the new Review actor to take. (`lifecycle.ts:112–174`; `bureau.ts:1017–1034`; `logic.ts:243–259`)
- The capture job commits the first seal/ledger pair before answering from the attempt result. (`bureau.ts:964–1015`)
- Ordinary hydration reads the stored seal/version rather than rerunning an old capture attempt; only the in-memory fresh reservation selects the capture path. (`bureau.ts:719–745`)
- The Bureau races the capture reply against actor exit and can return typed writer stop when it has no completed answer. (`bureau.ts:1021–1044`)
- Startup without a held record chooses capture; with a held record it chooses closing if reported, otherwise open. (`actor.ts:1049–1061`)
- A successful held capture opens; unsuccessful or no-result capture discards, linger expiry seals, and handover yields. (`actor.ts:388–420,475–477,1049–1061`)

## 12. Review commands and answers

- TRANSACT routes idle work to the request-keyed queued job in open or closing. (`actor.ts:519–528,913–920,1000–1027`; `logic.ts:262–273`)
- REPORT and requested AUTO_REPORT route to filing; REFRESH routes to its own refresh invoke. (`actor.ts:475–511,878–912`)
- The job or typed filing/refresh effect uses the door to commit and sends its caller’s result; the state machine consumes the returned evidence. (`bureau.ts:489–551,565–670,805–842`; `actor.ts:778–798,957–977,1000–1027`)
- STORE_CHANGED routes to authoritative restore, not a separate caller reply. (`actor.ts:512,547–562,912,981–998`; `logic.ts:302–313`)
- Inline mutation is legal only when the invocation’s InnerDoor holds the exact seal ID; it stages/commits inline rather than asking its own actor. (`bureau.ts:1073–1111`; `logic.ts:177–184,209–223`)
- A post transfers write ownership to the activation; interruption of just the waiter does not withdraw it. (`bureau.ts:852–917`)
- The posted completion callback hears the outcome before `settled` completes, including when the body never ran. (`bureau.ts:863–917`)

## 13. Review concurrency and restoration

- LAUNCH, TAKE_ORIGIN and RECONCILE are handled at the root even while work is busy. (`actor.ts:370–387`)
- Cancel trips the request latch without transitioning out of the committing state. (`actor.ts:389–399`; `bureau.ts:489–519`)
- YIELD transitions to the yielded final outcome. (`actor.ts:388,1060`)
- The Office’s stale check compares stored version before a command; watch freshening can independently detect change. (`bureau.ts:771–784`; `actor.ts:800–833`; `logic.ts:279–300`)
- Adoption uses authoritative read/commit output, retaining current seal or version when no replacement is provided. (`actor.ts:181–187`; `logic.ts:188–205,302–313`)
- A restored reported result can close open; removing the report in an authoritative restore can reopen closing. (`actor.ts:547–562,981–998`)

## 14. Open regions and clock

- Five parallel jobs project halt, serve settings, tick the watch, advance budget boundaries, and serialize work. (`actor.ts:585–771,773–1049`)
- Drain begins for the last fifth of the window or six minutes if longer, capped at half; lock begins at the deadline. (`window.ts:98–115`)
- Overdue work becomes eligible after the distinct two-minute grace, not a fourth public phase. (`window.ts:7–9,31–32`; `actor.ts:734–770`)
- CLOCK_SYNC reclassifies after freshening sees a wall-clock phase jump. (`actor.ts:709–717,800–828`)
- WINDOW_CHANGED reclassifies on the specified adoption paths: a changed deadline on ordinary work that raises it, or successful unreported open restore. (`actor.ts:189–195,709–717,963–1021`)
- Open idle serves due freshness, filing, reconciliation and probe in that order. (`actor.ts:833–878`)
- A failed or declined deadline filing can remain open and have overdue work set again. (`actor.ts:762–798`)

## 15. Filing and closeout

- Requested filing has a typed reply; internal deadline auto-file has no request ID/reply and is gated on arming. (`actor.ts:237–253`; `bureau.ts:565–638`)
- Liaison filing can return a typed hold rather than a Directive; the job commits what the transition hands back before mapping its answer. (`bureau.ts:489–551,612–638`)
- A reported adoption enters closing, which runs the epilogue as busy work before admitting further commands. (`actor.ts:465–479,778–798`)
- Closeout reads the report, calls the epilogue with the filing kind, then clears owed work if that operation returns. (`logic.ts:638–663`)
- Boot adopts home reported closures still owed after a stop. (`bureau.ts:1768–1790,1805–1843`)
- Recovered-review replay requests the same derived notice ID, not a newly minted message ID. (`logic.ts:594–628`)
- Closing idle delays release longer when a launch is open; a closing-idle take re-enters idle to recalculate the delay. (`actor.ts:45–50,299–301,475–518`)

## 16. Boot, gap and reconciliation

- Home is matching sealing host directory or matching resolved repository, independent of hints. (`bureau.ts:401–413,1750–1759`)
- Boot rebuilds owner and child hints for home open reviews and waits for adoption of home open reviews plus reported ones with owed closeout. (`bureau.ts:1762–1786,1805–1843`)
- Gap targets the union of local Office keys and home open reviews. (`bureau.ts:1846–1863`)
- Local reconciliation sends directly and may wait for receipt, not settlement; a miss marks work owed and detaches the bring-up. (`bureau.ts:1615–1644`; `actor.ts:382–384`)
- Quiet or unarmed hydration suppresses immediate reconciliation; eligible startup can consume an owed mark. (`bureau.ts:719–745`; `actor.ts:98–112`)
- Reconciliation waits for idle work and only invokes settlement if there are outstanding runs. (`actor.ts:833–875`; `logic.ts:355–373`)
- First arming sets the activation cutoff; the armed layer does that during build. (`bureau.ts:415–435,1904–1928`)

## 17. Stalled-owner recovery

- Eligible reviews are older than the activation, unreported, unhalted, Liaison-owned and not Ship-linked. (`logic.ts:378–383`)
- The candidate owner must be a current-Location Liaison session, neither archived nor reverted, orphaned or idle after qualifying success. (`logic.ts:389–419`)
- The probe needs a matching recorded seal; wake rechecks present custody, eligibility and stall under the same-seal door. (`logic.ts:425–453,464–489,569–585`)
- Existing durable halt wins; otherwise interruption at creation counts, but interruption exactly at resume does not. (`interrupted.ts:9–24`)
- Explicit resume clears halt; wake persists halt instead of sending when applicable history shows interruption. (`custody.ts:88–110`; `logic.ts:492–504`)
- A new wake checkpoints its intent before submission and returns admission evidence for the door to write after success. (`logic.ts:533–563`; `custody.ts:119–129`)
- An uncertain prior wake is never resent; matching synthetic history can record its admission. (`logic.ts:506–531`)
- A previously admitted wake is suppressed if not delivered in history or admitted since this activation started. (`logic.ts:506–519`)
- Timeout bounds the wait on the detached host submission, leaving uncertain intent rather than cancelling host admission. (`logic.ts:538–563`)

## 18. Local reads and retention

- Guarded Sessions read uses the local committed view when served and stored state otherwise, with the caller’s read guards and no queued claim. (`bureau.ts:1115–1154`)
- `sealFor` uses a committed read and binds a participating session through the read path rather than writing the review. (`bureau.ts:1131–1154`)
- `hinted` prefers an authoritative local seal that counts the session; otherwise it asks the bounded lookup fallback. (`bureau.ts:1672–1700`)
- `quiesced` waits for a serialized turn, settles the pair and runs the supplied body in its own scope. (`bureau.ts:1559–1597`)
- Retention counts a process claim, running local actor or local bound session as claimed. (`bureau.ts:1599–1613`)

## 19. Observation

- A stream-scoped observer locates a live local actor first, otherwise a held remote writer, otherwise an unheld review. (`bureau.ts:1258–1304,1339–1357`)
- Only remote following needs the holder token, to recognize a change of writer. (`bureau.ts:228–235,265–271,1168–1244`)
- Opening unheld tries quiet adoption immediately; after movement an unheld review waits for grace or an announcement. (`bureau.ts:277–302,1308–1325`)
- Adoption rechecks for a holder and, if still unheld, marks its startup as read-only before observing the Review Office. (`bureau.ts:1308–1325`)
- Remote following reads on announcement or budget boundary, then relocates on holder/locality change. (`bureau.ts:1168–1244`)
- A local source ending means relocation; a reported seal is emitted then ends the stream, and a failed read fails it. (`bureau.ts:214–273,1264–1284`)
- Deduplication compares identity and phase, so the same seal can be emitted at a new phase. (`bureau.ts:1347–1357`)

## 20. Launch origins

- A new writer reconstructs origins from the committed seal’s launching runs. (`actor.ts:169–179,347–364`)
- `launch` records the process hint before sending a direct local LAUNCH, which replaces that call’s actor entry. (`bureau.ts:1367–1383,1419–1429`; `actor.ts:370–380`)
- A successful local take removes the origin and records the correlated request receipt; the Bureau checks that exact receipt. (`actor.ts:224–235`; `bureau.ts:1495–1509`)
- `takeOrigin` consumes the process hint, using it as fallback only without a local matching origin; this need not remove another writer’s actor entry. (`bureau.ts:1478–1511`)
- `launchesBy` uses local open origins and committed launching runs for other claimed seals, including reported ones. (`bureau.ts:1431–1467`)

## 21. Settings and prefix

- A direct GET_SETTINGS_LINE uses a parallel region and a separate channel, not the work queue. (`actor.ts:601–674`; `bureau.ts:1515–1554`)
- Pending requests share a settings load; a successful result freezes even when no text exists. (`actor.ts:608–673`)
- An unreadable load serves failure text without freezing; the next request can retry. (`logic.ts:670–693`; `actor.ts:626–642`)
- Unserved or absent live service falls back to a bounded unfrozen read; served empty does not. (`bureau.ts:1515–1554`; `prefix.ts:32–93`)
- Capture/closing requests and closing’s pending waiters can be answered unserved without starting a load. (`actor.ts:422–444`)
- The three hook kinds share the sequence: one hinted lookup, Liaison settings first, then pass an available seal to lockdown. (`prefix.ts:69–135`)
- A timed-out unknown review gets the conservative unconfirmed path; a confirmed absence can still get settings but does not invoke the seal lockdown path. (`prefix.ts:105–135`)

## 22. Fresh capture, refresh and recheck policy

- Fresh/recheck reserve the ID and Window outside the retry; endpoint resolution and capture run inside it. (`lifecycle.ts:121–174,362–431`)
- A second refresh is refused; a matching fingerprint before or after capture yields an unchanged seal. (`lifecycle.ts:213–263,304–332`)
- A real refresh returns a revision of the same seal with new capture and cleared drift. (`lifecycle.ts:244–294,304–332`)
- Refresh carries marks for unchanged content and reopens moved evidence, except a refuted entry without a changed supporting-file hit. (`lifecycle.ts:176–198,265–294`)
- Recheck requires a reported source and creates a separate seal without rewriting the original. (`lifecycle.ts:335–342,362–431`)
- A worktree recheck keeps the old base but updates HEAD; a commit-pair recheck re-resolves both ends. (`lifecycle.ts:382–420`)
- Recheck does not pass a panel to the new seal. (`lifecycle.ts:408–427`; `tools.ts:18–27,56–64`)
- Only unchanged read coverage is eligible to carry. (`lifecycle.ts:431–436`)
- Confirmed findings and unresolved leads carry under new IDs, reopening leads and confirmed entries with moved evidence or affected live/missing dependencies. (`lifecycle.ts:435–506`)
