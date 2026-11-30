# Ship: scoring key

Award one point per numbered fact: **143 total; pass at 129/143**. Accept equivalent descriptions regardless of names. Citations locate baseline evidence, not additional grading requirements. All paths are relative to `packages/opencode-directorate/src/workflow/ship/` at `sem-base` (`e6e803f`).

## Q1. Commands

- (1) The Office parses the command text before asking the actor. (`office.ts:317–325`; `command.ts:149–166`)
- (2) The Office refuses attachments for status, pause, stop and forget. (`office.ts:317–325`; `command.ts:169–175`)
- (3) Status bypasses the actor's job queue and reads storage without writing. (`office.ts:331–348`)
- (4) Status falls back to the live actor's stored view only if the read fails or times out, not when the read succeeds with no ship. (`office.ts:331–348`; `storage.ts:39–50`)
- (5) Start enters kickoff decision with the request as typed. (`command.ts:149–166`; `actor.ts:628–633`)
- (6) Pause requests a paused-state commit for an active ship once no pending input blocks the command. (`actor.ts:600–608`)
- (7) Resume recomputes from a paused local ship whose attachments do not still need delivery. (`actor.ts:546–576`)
- (8) Stop cannot drop the record while an input is still recorded as pending. (`actor.ts:527–543`)
- (9) Forget allows the drop only for the exact pending ID recorded by Ship. (`actor.ts:527–543`)
- (10) Explicit `--recheck` is refused as a Ship request because Ship starts a new review. (`command.ts:149–166`; `actor.ts:622–625`)
- (11) An applicable command other than Forget checks history for sight of the local ship's exact pending input before acting. (`actor.ts:664–675,1820–1847`; `logic.ts:1116–1137`)
- (12) Forget requests storage removal rather than asking the host to cancel the pending input. (`actor.ts:526–544,1803–1818`; `logic.ts:1632–1643`)

## Q2. Incoming work

- (13) Manual commands and new seal notifications use the Office's FIFO ask. (`office.ts:351–373,378–407`)
- (14) Host event delivery bypasses the ask queue via the Office's direct path. (`office.ts:214–289,596–661`)
- (15) The idle hook uses the direct path for its child observation. (`office.ts:411–438`)
- (16) Model-context delivery uses the direct path and has a render queue separate from progress's inbox. (`office.ts:442–499`; `actor.ts:1249–1255`)
- (17) Host deletion and movement away become `DELETED` and `MOVED`, respectively. (`office.ts:599–618,654–660`)
- (18) Inbox events become `ENQUEUED` for admission and `SETTLED` for delivery or cancellation. (`office.ts:570–590,643–653`)
- (19) Host execution outcomes become `TERMINAL`, except shutdown interruption is ignored. (`office.ts:570–590,620–641`)
- (20) Session creation, stream idle and a same-location move are no-ops for this dispatch. (`office.ts:596–598,642–661`)
- (21) For a locally running ship, enqueue records kind by inbox ID for later settlement. (`actor.ts:877–894`)
- (22) Idle supplies observations of running children to store as awaited work. (`office.ts:411–438`; `actor.ts:895–902`)
- (23) An attributable own-input delivery advances the stored input from queued to delivered. (`actor.ts:445–453,711–720`; `state.ts:396–407`)
- (24) Cancellation of the ship's own queued input pauses with that input cleared. (`actor.ts:679–718`; `state.ts:373–381`)
- (25) The movement trigger pauses a locally driven running ship. (`actor.ts:877–878,900–901`)
- (26) Reconciliation marks a live actor due; otherwise the Office records it owed and requests hydration without awaiting it. (`office.ts:297–314`)
- (27) A stream gap marks both currently served actors and local running records for reconciliation. (`office.ts:555–569`)
- (28) Admission records the request ID when a job is queued; it is not the job's answer. (`actor.ts:930–949`; `office.ts:117–119,228–264`)
- (29) A wanted tap event not admitted in time fails as `ShipEventUnheard`. (`office.ts:238–246,275–288,609–618`)
- (30) After admission, reply timeout or actor stop does not turn the tap result into `ShipEventUnheard`; a successful tap share does not attest that the job finished. (`office.ts:244–288`)
- (31) An unanswered render leaves the request unchanged. (`office.ts:464–498`)
- (32) After direct admission the Office races the reply against actor stop within the remaining hook budget. (`office.ts:248–266`)

## Q3. Priority and cancellation

- (33) At rest, yield precedes deletion, which precedes render verdicts, ordinary FIFO jobs and due reconciliation, in that order. (`actor.ts:2034–2104`)
- (34) A deletion can preempt a held ordinary load; a superseded command hears that its ship is gone. (`actor.ts:387–395,1459–1464,1869–1898`; `logic.ts:1031–1038`)
- (35) Deletion does not preempt a write already in the committing state. (`actor.ts:1671–1698,2034–2067`)
- (36) A matching cancelled command is stopped before its own mutation at the latch. (`actor.ts:423–435,584–591,1763–1771`)
- (37) Persisted inquiry evidence is not rolled back by that cancellation. (`actor.ts:1671–1698,1829–1847,584–591`)
- (38) Sender cancellation does not apply that latch to hooks or host events. (`actor.ts:423–435`)
- (39) Taking a deletion invalidates the pending render verdicts with no replacement. (`actor.ts:2045–2067`)

## Q4. States and regions

- (40) Progress serializes normal jobs. (`actor.ts:1456–1458,2034–2104`)
- (41) Context can answer a model request independently of progress. (`actor.ts:1249–1255,1374–1393,2144–2157`)
- (42) Watch rearms a timer and marks reconciliation due instead of submitting input. (`actor.ts:2160–2179`)
- (43) Restore chooses the resting leaf from the currently read or adopted Ship record. (`actor.ts:339–366,2138–2142`)
- (44) Absent means there is no record in the actor's current view. (`actor.ts:340–343,2138–2142`)
- (45) Waiting means the next Ship input has not been delivered. (`actor.ts:345–347`; `state.ts:379–405`)
- (46) Executing is the active own-turn case, including the active state before submission. (`actor.ts:349–357`; `state.ts:425–433,451–459`)
- (47) Parked-for-children means the input turn has been consumed and children remain awaited. (`actor.ts:349–357,463–477`; `state.ts:335–340`)
- (48) Woken-by-notice is active without own inbox input but with a delivered notice's wake time. (`actor.ts:349–352`; `state.ts:304–315`)
- (49) Paused pending still names a queued input; paused clear does not. (`actor.ts:359–363`; `state.ts:229–231`)
- (50) Complete means the decision found the Directive clean. (`actor.ts:365–366`; `step.ts:324–335`; `state.ts:471–473`)
- (51) Dropping raises `GONE` on either invoke outcome, so the actor's final `gone` state is not proof that storage removal succeeded. (`actor.ts:1160–1161,1192,1803–1818`; `logic.ts:940–944,1632–1640`)
- (52) Yielded is final for writer stand-down at rest, not deletion. (`actor.ts:1246,2034–2039,2183–2189`)

## Q5. Working states and capabilities

- (53) Loading refreshes the stored ship before routing a job. (`actor.ts:1869–1898`; `logic.ts:1061–1105`)
- (54) Submitting invokes the effect that owns the intent/send/outcome sequence. (`actor.ts:2144–2157`; `logic.ts:1429–1495`)
- (55) Confirming checks the exact uncertain input ID in history. (`actor.ts:1699–1737`; `logic.ts:1139–1153`)
- (56) Proving reads evidence for a prior writer's input from host history. (`actor.ts:1901–1928`; `logic.ts:1255–1273`)
- (57) Attributing evaluates a current writer's input using live-equivalent evidence. (`actor.ts:1514–1556`; `logic.ts:1233–1253`)
- (58) Repairing probes the stamp outcome for a stored pending attachment; an inconclusive probe keeps `attachPending` set. (`actor.ts:1987–2027`)
- (59) One activation's actors share its Desk, which provides the effect capabilities and reply channels. (`logic.ts:437–465,1039–1049`; `office.ts:104–120`)
- (60) The Host port supplies session/inbox/history evidence, not the next-step decision. (`logic.ts:632–635,754–795,886–895,947–961`)
- (61) Ship's store reads and writes durable records under per-session keys. (`storage.ts:21–62,85–106`)
- (62) The machine routes the job and adopts an effect's write receipt rather than writing storage in the transition. (`actor.ts:329–337,409–421,1671–1698`)
- (63) Explicit actions answer no-write or refusal paths. (`actor.ts:957–1009,1473–1478,1976–1985`)
- (64) An answering commit effect uses the write attempt's exit to settle the job; it can report failure without a confirmed write. (`logic.ts:1596–1629`)
- (65) A manual decision that stores a state without sending a continuation returns status instead of plain success. (`logic.ts:1596–1629`; `actor.ts:409–414`)

## Q6. Submit and commit

- (66) The exact intent must be known stored before any host send. (`logic.ts:1429–1468`)
- (67) Manual admission uses the prompt and delivery information retained by request. (`logic.ts:808–843`)
- (68) Automatic admission sends an inert marker, not the continuation instructions. (`logic.ts:798–807,1470–1473`; `handoff.ts:237–282`)
- (69) The manual host wait can end on activation close. (`logic.ts:467–476,808–843`)
- (70) The automatic send cap ends the wait for the detached host operation, not the operation itself. (`logic.ts:423–433,594–606`)
- (71) A definite typed refusal or missing invocation selects an unqueued record to persist. (`logic.ts:162–177,1445–1453,1475–1485`; `handoff.ts:285–296`)
- (72) An uncertain send selects a paused record that retains the possibly queued input ID. (`logic.ts:162–177,1475–1485`; `handoff.ts:285–296`)
- (73) If send succeeds but the acknowledgment write fails, recovery in submission retries storage, not the send. (`logic.ts:1482–1493`)
- (74) The submit effect settles the job after the applicable bounded write attempts, not after an unbounded wait for every operation to end. (`logic.ts:553–587,1429–1495`)
- (75) The actor adopts the returned successful write, not a proposed or merely started write. (`logic.ts:1434–1458`; `actor.ts:2144–2157`)
- (76) A successful inquiry commit can leave the command unanswered so its own action can run next. (`logic.ts:1596–1629`; `actor.ts:1671–1698`)
- (77) A late host admission is not joined as an outstanding storage write. (`logic.ts:545–614`)

## Q7. Handover and bounded work

- (78) In-process handover transfers queued hook jobs in order without their old request IDs. (`actor.ts:220–254`)
- (79) In-process handover also transfers the transient inbox-kind index. (`actor.ts:237–254`; `office.ts:128–140`)
- (80) Commands, seal asks and model render requests do not transfer as jobs. (`actor.ts:225–254`; `office.ts:158–179`)
- (81) An interrupted hook still in loading can be replayed at the front of the handover queue. (`actor.ts:237–254`; `office.ts:158–177`)
- (82) Work cut off past loading leaves reconciliation owed rather than replaying that job. (`office.ts:158–179`)
- (83) The successor loads the durable ship and pending attach rather than restoring an actor snapshot. (`office.ts:122–157`; `logic.ts:1061–1105`)
- (84) An unreadable handover marks recovery due. (`office.ts:130–140`)
- (85) The storage deadline bounds the join; the detached step continues waiting for or holding the session permit until it exits. (`logic.ts:423–433,553–587`)
- (86) Ship registers a post-actor-stop join of outstanding session storage steps, including those whose earlier wait timed out; that join waits for exit, not successful persistence. (`office.ts:142–179`; `logic.ts:553–587,608–614`)
- (87) Boot requests actors for running ships belonging to this location, including candidates on later storage pages. (`office.ts:502–552`)

## Q8. Reconciliation

- (88) A locally owned running ship from another boot is immediately due on restore if admission is not uncertain. (`actor.ts:375–384,1118–1127`)
- (89) A prior boot's uncertain admission alone waits for watch; another owed trigger can still make it due sooner. (`actor.ts:375–384,1118–1127,2160–2179`)
- (90) Reconciliation observes host location and execution before deciding how to use history. (`actor.ts:1930–1969`)
- (91) A non-idle host session waits instead of attempting advancement. (`handoff.ts:165–183`)
- (92) For the same boot an unknown settlement time or age below 10 seconds defers proof; equality does not defer it. (`handoff.ts:134–140,165–183`)
- (93) Confirmation uses exact ID presence in history to clear uncertainty and proceed to proof. (`actor.ts:1708–1729`; `logic.ts:1139–1153`)
- (94) A confirmation miss pauses and keeps the pending input unless supersession justifies clearing it. (`actor.ts:1732–1737`; `state.ts:359–381`)
- (95) Unproven prior-boot history does not authorize advancement. (`actor.ts:503–515,1901–1928`)
- (96) Traced successful recovery still checks blockers before choosing the next step. (`actor.ts:503–524,1558–1598`)
- (97) Recovering an uncertain admission never re-sends that same input. (`actor.ts:1708–1737`)
- (98) A moved host session is classified for pause before execution-idle checks. (`handoff.ts:165–183`; `actor.ts:1939–1969`)

## Q9. Attachment repair

- (99) A kickoff attachment must name this Ship while it is on its first review with no chain tip. (`actor.ts:772–785`)
- (100) A kickoff candidate with a scope that does not match the requested scope can pause the ship. (`actor.ts:787–800`)
- (101) A later attachment must recheck the current tip while the ship is on the matching recheck or finish step. (`actor.ts:801–807`)
- (102) Ship persists the repair record before asking for a Review stamp. (`logic.ts:849–878`)
- (103) The Review port supplies the seal's recorded owner; Ship itself writes the chain, not the stamp. (`logic.ts:849–863,968–978`; `handoff.ts:333–359`)
- (104) When Ship has its local owner ID, repair re-asks the stamping port before consulting the review record on failure. (`logic.ts:849–863,1001–1028`)
- (105) A stamp naming this Ship joins the chain without duplicating an existing entry. (`handoff.ts:333–359`)
- (106) A foreign or missing stamp for a candidate not already linked can pause a non-complete ship. (`handoff.ts:333–359`; `actor.ts:1994–2027`)
- (107) An unanswered ask with a still-present but unstamped seal leaves attachment pending. (`logic.ts:995–1028`; `actor.ts:1994–2027`)
- (108) Linking attempts the optional chain/stop write before removing the pending attach record; entering linking is not proof that either storage step succeeded. (`actor.ts:2011–2022`; `logic.ts:968–978,1557–1590`)

## Q10. Render

- (109) Rendering is limited to a locally owned running record that still tracks the plan's marker as its own inbox input. (`logic.ts:1684–1695`)
- (110) The requested marker must be the exact plan marker at a user-role entry. (`handoff.ts:65–98`; `actor.ts:1299–1355,1404–1448`)
- (111) The origin must precede the marker in the request. (`handoff.ts:83–98`; `actor.ts:1299–1327`)
- (112) An unrendered prior-boot plan must still yield the same prompt text under current step policy after rewinding the plan round. (`actor.ts:1329–1342`; `logic.ts:718–728,1718–1738`)
- (113) A replacement reply requires a confirmed render flag on the matching stored plan; the flag alone does not establish that the waiting hook received or applied the reply. (`logic.ts:900–934,1740–1770`; `office.ts:473–498`)
- (114) Progress handles deferred non-render verdicts, writing only if still applicable and settling the model request without replacement. (`actor.ts:822–864,2072–2077`; `logic.ts:511–519`)
- (115) While submitting, the render region drops the verdict and answers without replacement. (`actor.ts:822–842,1285–1297`)
- (116) Under the shared permit, a render re-reads the record and will not recreate a deleted ship or write onto a different plan. (`logic.ts:900–944`)
- (117) Progress preserves a render already recorded for the same plan. (`handoff.ts:304–314`; `logic.ts:616–630`)
- (118) Write receipts must be strictly newer to be adopted; that guard does not order independent storage reads. (`actor.ts:328–337,1869–1894`)

## Q11. Attribution and children

- (119) History checks for the exact origin stamped with the matching Ship identity. (`evidence.ts:27–40,110–125`)
- (120) A later ordinary user input supersedes the Ship lead. (`evidence.ts:127–131`)
- (121) A required marker must be a synthetic history message after the origin. (`evidence.ts:106–137`)
- (122) Completed checkpoints count when origin or marker evidence is missing; speculative compaction is not a completed checkpoint. (`evidence.ts:95–104,139–152`; `actor.ts:1310–1319`)
- (123) Terminal attribution allows equality at delivery or, with no own inbox input, at the notice wake boundary. (`handoff.ts:192–194,222–225`)
- (124) A child notice must identify an awaited child and be at least as recent as its latest observed start. (`handoff.ts:201–216`; `evidence.ts:256–267`)
- (125) A matching notice cancellation pauses when the ship has no queued input. (`handoff.ts:201–220`)
- (126) A finished child's notice grace still holds at exactly 30 seconds. (`evidence.ts:24–25,229–245`)
- (127) Rendering alone is not turn success evidence. (`actor.ts:1343–1372`; `logic.ts:1740–1770`)
- (128) Idle time alone does not establish a settled turn after the input. (`evidence.ts:200–214`)
- (129) A history item missing without known delivery does not prove either success or cancellation. (`evidence.ts:182–206`)
- (130) A later success cannot erase an earlier failed turn since that input. (`evidence.ts:214–226`)

## Q12. Step choice

- (131) The pure policy chooses one step from the current saved review, ledger and target observation, not the model's response. (`step.ts:35–50,182–186,277–286`)
- (132) A valid request with no seal selects initial review. (`step.ts:246–256`)
- (133) An unreported eligible seal selects Liaison resume. (`step.ts:265–275`)
- (134) A changed target fingerprint selects recheck before considering fixes. (`step.ts:284–309`)
- (135) A current moving target with confirmed findings selects fix. (`step.ts:309–322`)
- (136) Confirmed findings on a fixed commit cause a pause. (`step.ts:309–315`)
- (137) A current unclean Directive without confirmed fixes selects finish rather than conclude. (`step.ts:309–342`)
- (138) Conclusion requires fresh reviewed content, a complete Directive and neither confirmed findings nor unresolved leads. (`step.ts:172–175,277–335`)
- (139) Missing panel coverage on a reported review pauses rather than filling coverage through recheck. (`step.ts:177–180,230–237`)
- (140) Failure to inspect required review/target evidence pauses. (`step.ts:239–244,277–282`)
- (141) Another step identical to the last is refused as no progress. (`step.ts:214–225`)
- (142) Another step is blocked at the 30-round limit. (`step.ts:80–84,195–205`)
- (143) A new review is blocked at six reviews since start or latest manual resume. (`step.ts:80–84,195–212`)
