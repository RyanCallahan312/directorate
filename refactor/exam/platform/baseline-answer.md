Citations are relative to `platform/`. Where the supplied source only calls an imported API or duty, the answers distinguish that call from behavior not shown here.

### 1–70 · Mailroom, Pump, and permits

1. The Office maps the key to a claim and finds or starts its local Pump; it submits the ask to that Pump (`mailroom.ts:1821–1847,1856–1878,1964–1986`).
2. A receipt alone is not admission. The returned snapshot must satisfy `spec.accepted(snapshot) === requestId`; on a stopped receipt, the final snapshot can still prove admission (`mailroom.ts:1701–1720`).
3. The aggregate’s application logic supplies the answer through `Channel.reply(requestId, exit)`; the Pump observes the reply, rather than computing it (`mailroom.ts:316–321,1487–1504,1973–1989`).
4. It waits for the still-live aggregate to become not busy, within the remaining original deadline, then returns the reply even if that idle wait times out (`mailroom.ts:1341–1345,1989–2007`).
5. Tell settles the delivery attempt as `delivered`, not an application reply or proof of admission (`mailroom.ts:1684–1697,991–1004,2152–2167`).
6. Both `ActorStoppedError` and `EventRejectedError` receipts count as `told`, so the tell settles successfully (`mailroom.ts:1688–1697,991–1004`).
7. Direct sends straight to an active local aggregate under an active Pump in `live`; the Pump need not be idle (`mailroom.ts:1395–1408,1941–1945,2015–2027`).
8. It returns `false` on either rejected or actor-stopped receipt (`mailroom.ts:2019–2025`).
9. Observe waits for the Pump to be live and the aggregate to be active, not for command backlog or aggregate idleness (`mailroom.ts:727–755,1924–1938,2052–2062`).
10. No. The tool deadline bounds acquisition; the returned snapshot stream is not wrapped in that deadline (`mailroom.ts:2052–2062`).
11. Yes. `actor` checks the aggregate’s active status, not the Pump’s state, so it can return one during stopping while it remains active (`mailroom.ts:1395–1398,1952–1957`).
12. `peek` needs both an active local Pump in `live` and an active aggregate; neither has to be idle (`mailroom.ts:1395–1408,2065–2071`).
13. `keys` enumerates the original keys of local handles whose Pumps are active in `live`, without separately checking aggregate status (`mailroom.ts:1404–1408,2043–2047`).
14. Mailroom owns accepted post work in a tracked fiber under its `root` scope, independently of the submitter (`mailroom.ts:2131–2146`).
15. The callback receives an `Exit` containing the reply or a failure from execution, hydration, or Mailroom; interruption before the callback gets an interruption `Exit` (`mailroom.ts:2085–2091,2100–2138`).
16. It joins the posted fiber, including callback execution and reply-slot cleanup, and returns the fiber’s result (`mailroom.ts:2114–2128,2141–2146`).
17. Channel owns the deadline and the request-ID map of deferred reply `Exit`s, not the pending event bodies (`mailroom.ts:294–321,1126–1137,1379–1387`).
18. `false`: a missing slot returns `false` explicitly, and an already-completed deferred does not complete again (`mailroom.ts:316–321`).
19. `AskTimedOut`, carrying the claim key and request ID. Its message warns that the command may still complete (`mailroom.ts:196–209,1348–1359`).
20. External interruption remains interruption, not `AskTimedOut`. Once enqueued it sends `CANCEL` and the ask forgets its reply slot; the deadline uses a separate typed timeout failure (`mailroom.ts:1348–1359,1877–1885,2007–2008`).
21. `WriterStopped` when the admitted writer stops and no reply is available (`mailroom.ts:1487–1504,850–872,1479–1481`).
22. The Office family’s supplied `spec.hydrate(key)` creates the aggregate, using the new Pump’s resource scope (`mailroom.ts:1321–1323,1595–1602,1754–1765`).
23. Settle it on this Pump as `WriterStopped`; do not retry admitted work on the successor (`mailroom.ts:847–872,1886–1891,1898–1917`).
24. `ask`, `tell`, and `watch` envelopes can queue, along with `STEP_DOWN` and `CLOSE(flush)`. `CANCEL` and `END` are not FIFO entries (`mailroom.ts:331–355,601–629`).
25. `watch`: existing watches are delivered on entry to `live`, and new ones in `live` settle immediately instead of queueing (`mailroom.ts:727–755`).
26. Remove the matching entry and settle it as cancelled, interrupting its deferred. In `claiming`, cancellation of the last entry also starts stopping (`mailroom.ts:602–609,637–648,1452–1464`).
27. It latches `serving.cancelled` instead of aborting the running step. The result is then handled; if the offer did admit the command, the Pump sends the aggregate cancellation and settles (`mailroom.ts:820–828,904–935,943–999`).
28. It settles the request as cancelled, clears `serving`, and returns to live idle without another offer (`mailroom.ts:1021–1039`).
29. It sends the family cancellation event to the live aggregate, settles the request as cancelled, and moves to settling (`mailroom.ts:876–886,1534–1539`).
30. A monitor sends `END` when the aggregate’s snapshot stream finishes draining (`mailroom.ts:1642–1649`).
31. On reaching `live.idle`, latched `END` sends the Pump to stopping before it examines the FIFO head (`mailroom.ts:617,771–783`).
32. It attempts the claim: a grant leads to hydration, a held claim with attempts left leads to waiting, and refusal or exhaustion fails queued requests and stops (`mailroom.ts:653–679,1507–1532`).
33. It requests the holder’s handover via `claims.yield`, bounded by the close deadline, then returns to asking on completion or error (`mailroom.ts:683–688,1746–1749`).
34. Hydration must succeed, the activation must still accept commands, and the claim must still name this Pump’s holder token. Only then is the aggregate stored and the Pump allowed into `live` (`mailroom.ts:697–723,1595–1620`).
35. With no head it stays idle. Otherwise it processes the head: close or step-down yields, watch settles, tell goes straight to offering, and ask goes to freshness (`mailroom.ts:771–814`).
36. It checks that the envelope remains and asks the optional `spec.stale` check. If adoption is needed, it sends the returned event, checks its receipt, and waits for idle on success (`mailroom.ts:1558–1594`).
37. It looks up and delivers the envelope event, then classifies the receipt as tell delivery, matching admission, busy, ignored, rejected, or stopped (`mailroom.ts:1673–1725`).
38. It waits for the busy aggregate to become not busy or stop, without a local idle cap, before reoffering (`mailroom.ts:1021–1025,1341–1345,1662–1672`).
39. It races reply arrival against aggregate stop; after stop it checks whether a reply is already available (`mailroom.ts:1487–1504`).
40. It waits for aggregate idle or stop, capped by the 30-second close deadline, before returning to `live.idle` (`mailroom.ts:172,1010–1018,1341–1345,1662–1672`).
41. For an active aggregate, it sends the family’s yield event, ignores receipt failures, and drains snapshots under a 10-second flush budget before stopping (`mailroom.ts:175,1093–1107,1540–1556`).
42. It closes the aggregate resource scope first, then releases the claim, announces the change, removes the matching handle, and signals `stopped` (`mailroom.ts:1732–1744`).
43. `stopped` is the final Pump state; both success and failure of the stop invocation lead there (`mailroom.ts:1061–1078`).
44. Remaining entries settle as `requeue`; their submitters try Pump acquisition again within the retry limit. Lifecycle controls are discarded, not resubmitted (`mailroom.ts:1064–1087,1093–1116,1886–1917`).
45. Queued `STEP_DOWN` always uses `flush: true` (`mailroom.ts:810–813`).
46. `CLOSE` bypasses the queue and goes straight from claiming to stopping, without yielding (`mailroom.ts:634–650`).
47. `evict` sends `CLOSE` with `flush: false` and awaits the handle’s stopped signal; no handle means no-op (`mailroom.ts:2030–2041`).
48. An open activation accepts new work unless its epoch is fenced (`mailroom.ts:1194–1199,1283–1289,1824–1845`).
49. `standingDown` refuses new commands while invoking the drain and records whether to reopen when it completes (`mailroom.ts:1201–1214,1283–1289`).
50. `suspended` is a completed temporary stand-down: admissions stay shut, but `RESUME` can reopen it (`mailroom.ts:1201–1221,1283–1289`).
51. `fenced` permanently refuses admissions for that activation, drains to `drained`, and ignores resume and suspend (`mailroom.ts:1188–1199,1283–1289,2174–2176`).
52. `drained` is the final activation state after the fenced drain completes; it is not itself a join of all background work (`mailroom.ts:1188–1192,2197–2214`).
53. It completes in `suspended`: the last `SUSPEND` clears the pending resume (`mailroom.ts:1201–1213`).
54. `FENCE` takes it to `fenced`; the fenced drain ends in `drained`, regardless of any pending resume (`mailroom.ts:1188–1192,1201–1213`).
55. The 30-second cap ends the close waiter, not the incumbent’s claim authority. The epoch is already fenced against new claims, but existing writers retain their claims until they stop; cleanup continues in the background (`mailroom.ts:2174–2176,2192–2226; claims.ts:352–376,400–403`).
56. Mailroom’s `root` scope owns them: Pump scopes are children of `root`, and posted fibers fork directly into it (`mailroom.ts:1754–1774,2141–2146`).
57. The separate `lifetime` scope owns the activation actor and is closed by background finishing (`mailroom.ts:1242,1257–1269,2213–2216`).
58. Mailroom’s `afterDrain` scope retains the lease-attempt child scope on grant and survives the close waiter (`mailroom.ts:2213–2221,2236; station.ts:567–584,1324–1331`).
59. After the activation reaches `drained`, close takes a snapshot of the currently posted fibers and waits on them for up to 30 seconds before closing `root` (`mailroom.ts:2197–2207`).
60. The activation drain runs all registered Office drains concurrently; each Office drain asks its Pumps to close with flush and waits for them to stop (`mailroom.ts:1257–1268,1798–1818`).
61. An Office owns its family operations, keyed lock, local Pump handles, and routing and submission logic; activation coordinates the drains rather than doing that routing (`mailroom.ts:1257–1268,1317–1338,1362–1392,1821–1878`).
62. The Pump desk works with the handle’s pending envelopes: event suppliers, delivery/settlement deferreds, and reply observers. Channel owns the answer slots themselves (`mailroom.ts:294–321,1126–1137,1373–1387,1452–1464,1673–1689`).
63. One semaphore map per evaluation of `keyedLock`, shared by users of that instance; each Office obtains its own evaluation (`keyed-lock.ts:10–42; mailroom.ts:1362–1364`).
64. `processLock` shares one global table across same-process instances, partitioned by the constructed `family:key` string (`keyed-lock.ts:44–78,84–106`).
65. The waiter behind the cancelled one still waits for the predecessor ahead of it to finish. Cancellation releases the middle waiter’s own link but does not bypass the earlier link (`keyed-lock.ts:93–112`).
66. The tracked submission count must be zero (`mailroom.ts:1291–1309,1898–1920`).
67. The activation snapshot must not have the `busy` tag (`mailroom.ts:1188–1214,1291–1294`).
68. Every registered quiet probe must return true (`mailroom.ts:1291–1294,2297–2300`).
69. An active Pump must be in `live.idle` with an empty FIFO, and any active aggregate must be not busy. A missing Pump snapshot is not quiet (`mailroom.ts:1780–1794`).
70. No. Inspection checks submissions and probes, not fiber completion; posted callbacks can outlast counted submission, and `detach` is not included in the predicate (`mailroom.ts:1291–1309,2114–2128,2141–2146,2252`).

### 71–136 · Station, tap, and process Claims

71. `Station.start` creates a scoped Station machine actor with a per-Station desk, supplied duties and services, and location and activation inputs (`station.ts:1322–1341`).
72. `leasing` invokes lease acquisition in a fresh child scope; an acquisition failure becomes `Unavailable` (`station.ts:567–577,803–805,1180–1213`).
73. It sends Mailroom `RESUME` (`station.ts:579–581; mailroom.ts:2278`).
74. The attempt scope is closed immediately for a non-grant (`station.ts:570–584`).
75. Both outcomes enter `standby`, carrying the corresponding reason and no lease token (`station.ts:1194–1208`).
76. After 15 seconds, standby reenters `leasing` (`station.ts:62,1005–1008,1215–1217`).
77. Boot, lease holding/watch, and the event tap run as parallel regions (`station.ts:1038–1079,1153–1155`).
78. It waits for Mailroom to report open, with a 30-second cap; a terminal non-open result fails rather than calling the boot duty (`station.ts:825–842; mailroom.ts:172,2263–2276`).
79. It retries by returning to `scanning` after 15 seconds (`station.ts:62,1005–1008,1041–1055`).
80. `boot.ready` gives the snapshot its `ready` tag, which is what passes tool/command admission (`station.ts:1048,1229–1234,1300–1309`).
81. They get the boot-failed `StationNotReady` error (`station.ts:1250–1262,1300–1309`).
82. They get the startup `StationNotReady` error when the tool deadline expires before a decision (`station.ts:1245–1248,1300–1304; mailroom.ts:81`).
83. `ServerElsewhere`, with the known peer PID and optional host (`station.ts:77–88,110–121,1264–1271`).
84. `LeaseUnavailable` with the recorded reason (`station.ts:125–133,1264–1271`).
85. `MailroomClosed` for `"the Directorate"` (`station.ts:1243,1259–1272,1286–1293`).
86. No. Admission checks `ready`, not the tap’s `busy` tag (`station.ts:1048,1087–1107,1300–1309`).
87. Yes. Hook serving checks whether Station is `active`, independently of boot readiness (`station.ts:1237–1241,1312–1316`).
88. `false`; the bounded lease wait’s typed failure is converted to not serving (`station.ts:1312–1316; mailroom.ts:129–149`).
89. It takes the grant token from `context.lease` and passes it to `duties.lost(token)` through the guard (`station.ts:807–811,1062–1067,1184–1192`).
90. Completion of the lease-loss guard in `holding` transitions to `deposing` (`station.ts:807–811,1062–1067`).
91. The detached worker must finish `mailroom.suspend`—including the stand-down drain—before closing the surrendered lease scope (`station.ts:922–935; mailroom.ts:2286–2293`).
92. It bounds the join on that worker, not the worker’s drain or the lease’s lifetime (`station.ts:925–945`).
93. It unregisters the tap, fences Mailroom, and waits up to 30 seconds for `mailroom.drained` (`station.ts:962–970`).
94. `closed` is the final Station state; the drain invocation leads there on either success or error (`station.ts:1156,1172–1179`).
95. Closing the Station child scope stops its actor and thus its tap and boot invocations. That stop is registered both before Mailroom close and as a finalizer (`station.ts:1322–1353`).
96. A holder lookup after the bounded join supplies a peer refusal if found; no holder or a typed lookup failure gives the lost-lease `Unavailable` reason (`station.ts:904,937–954,1158–1167`).
97. `opening` accepts `SUBSCRIBED`, emitted by the tap stream with an opening token (`station.ts:740–754,1136–1145`).
98. It registers the tap and checks precedence. If eligible, it starts gap reconciliation, attempts owed replay within the opening window, and settles the opening token (`station.ts:671–699,863–885,1117–1133`).
99. It accepts `ITEM`, saves its token, and enters handling (`station.ts:1109–1115`).
100.  It routes the item, settles its token, raises shutdown if indicated, clears the opening window, and returns to idle (`station.ts:1087–1106`).
101.  `subscribing` owns the event-stream invocation across opening, marking, idle, and handling; stream end or failure sends it to backoff (`station.ts:1071–1085,1086–1151`).
102.  After five seconds it reenters `subscribing`, starting a fresh stream invocation (`station.ts:65,1005–1008,1074–1085`).
103.  It indexes a desk entry with an optional host event and its acknowledgment deferred. The opening entry has no host event (`station.ts:486–489,740–754`).
104.  The stream awaits the previous token’s deferred before emitting again, even with a buffered chunk; settling the token releases that gate (`station.ts:656–664,755–785`).
105.  The handling completion raises internal `SHUTDOWN` when routing returns `true` (`station.ts:1093–1098`).
106.  A decoded `location.shutdown` counts as local if unnamed or if its serialized Location equals this Station’s key (`station.ts:426–431,616–622`).
107.  No. Any decoded shutdown returns immediately, with `false` for a foreign named Location, before the live shares (`station.ts:616–638`).
108.  The child-parent hint is written immediately after decoding child creation, before shutdown, precedence, replay, or deduplication (`station.ts:606–634`).
109.  On the processed live path, it drops the hint after both share calls return; earlier skips bypass the drop (`station.ts:624–644`).
110.  It skips owed replay and live handling for that item, including the duplicate check and both shares. Parent hints and shutdown are handled earlier (`station.ts:400–404,606–638`).
111.  It suppresses both live shares for the later occurrence across eligible Locations; the process-wide ID filter runs after owed replay (`station.ts:195–240,629–638`).
112.  Ship (`hear`) first, then review (`apply`) (`station.ts:526–529,637–638`).
113.  `StationDuties.missed(share, event)` receives it for reconciliation, forked into the Station scope (`station.ts:494–522`).
114.  It reads the process-global owed-event table for the same serialized Location, subject to retention limits (`station.ts:253–269,288–334,536–539`).
115.  Neither. Replay invokes the review `apply` share directly, outside the live ID filter and without Ship (`station.ts:526–561,629–638`).
116.  A fresh subscription runs the supplied `gap` reconciliation and attempts owed-event replay instead of resuming from a saved cursor. The gap duty’s implementation is not shown (`station.ts:176–186,671–699,713–733,1074–1085`).
117.  `false` for the first subscription of a grant, `true` for later ones. The count resets on each grant and increments on `SUBSCRIBED` (`station.ts:1117–1145,1184–1190`).
118.  The opening wait stops joining it at the deadline, but the gap fiber keeps running in the Station scope (`station.ts:675–694`).
119.  The first event can reuse the window only if marking supplied a deadline and the clock has not passed it; otherwise replay gets a fresh budget. Handling clears the stored window (`station.ts:445–452,629,1093–1103,1124–1130`).
120.  Replay puts back the interrupted current event and all unprocessed events, not earlier completed entries, subject to the owed table’s cap (`station.ts:337–342,536–562`).
121.  Payload expiry does not clear the separate reconcile mark. That mark has its own bounded set and is removed by consumption or size eviction (`station.ts:302–334; claims.ts:235–243,277–307`).
122.  Nothing in those tables themselves: the claim, hint, and tap tables are in-memory `globalThis` state, not persisted by this source (`claims.ts:98–114,140–150,235–261; station.ts:345–369`).
123.  Workspace identity (`workspaceID ?? ""`) partitions taps within the same directory (`host-record.ts:8–9; station.ts:373–380,1358–1359`).
124.  `Granted`, after storing the holder token, epoch, and handover thunk (`claims.ts:352–376`).
125.  It grants again and updates those stored fields, including the thunk (`claims.ts:359–376`).
126.  `HeldBy` with the old writer’s token and epoch; it does not take ownership (`claims.ts:363–369`).
127.  A fenced requesting epoch gets `Fenced` before holder identity is considered, even for the same holder (`claims.ts:352–369`).
128.  One in-flight native thunk execution per key; simultaneous askers join the same retained Promise (`claims.ts:462–482`).
129.  Interrupting one wait does not cancel the native handover or the other waits; they await a shared Promise with no waiter-owned cancellation wired into it (`claims.ts:154–161,468–482`).
130.  No. Rejection is swallowed and pending bookkeeping can clear, but claim ownership still requires explicit release and a successful acquisition (`claims.ts:154–161,316–326,359–376,474–482`).
131.  Cleanup deletes the pending entry only if it is still the exact same Promise (`claims.ts:474–478`).
132.  No. Release requires an exact match against the current holder token (`claims.ts:316–326,429–430`).
133.  Only claims currently recorded under that epoch and still carrying a holder. It also clears that epoch’s fence (`claims.ts:435–448`).
134.  A payload-free notification: `announce(key)` calls that key’s listeners with no arguments (`claims.ts:191–213`).
135.  It preserves the different, currently stored seal hint (`claims.ts:393–398`).
136.  `takeLeft(key)` returns and deletes carry-over text; `takeReconcile(key)` removes the mark and returns whether it existed. Launch hints are separately consumed by call ID via `takeLaunchHint` (`claims.ts:290–307`).

### 137–198 · Host and filesystem edge

137. Each scoped command invocation owns its spawned child handle. Each pipe gets an independent fold accumulator for its chunks and byte count (`command.ts:49–71,79–101,117`).
138. Concatenated stdout bytes as a `Uint8Array`, not decoded text or stderr (`command.ts:94–107`).
139. It retains the stdout bytes and a message from trimmed, decoded stderr, or a fallback exit-code message (`command.ts:109–115`).
140. The collector fails the command with a typed error naming the overflowing pipe. The concurrent collection is under the command’s child scope; there is no successful truncated output (`command.ts:56–64,82–101,117`).
141. A typed `DirectorateCommandError` with `timed out after …s`, without a numeric exit code or stdout (`command.ts:15–22,130–137`).
142. Caller interruption stays interruption and unwinds the scoped run; only the runner’s own timeout branch constructs the typed timeout error (`command.ts:117–137`).
143. It becomes a `DirectorateCommandError` with code `"NotFound"` and `notInstalled === true` (`command.ts:7–9,15–27,118–128`).
144. If the typed error carries stdout and its numeric exit code is in the supplied allowlist, Git returns the decoded stdout (`git.ts:164–185`).
145. Exit `128` with a message containing `"not a git repository"`; the probe requests `LC_ALL=C` (`git.ts:252–266`).
146. Numeric exit `128` becomes `undefined`; other typed failures become `UnreadableFile` (`git.ts:195–215`).
147. Both convert typed failures to `false` (`git.ts:218–234`).
148. `MissingHistory`, saying the ref could not be resolved to a commit and suggesting fetching it (`git.ts:308–324`).
149. `head` falls back to the empty-tree object ID from `git hash-object -t tree --stdin` (`git.ts:273–276,298–306,640`).
150. It reads the second line of the raw `git cat-file commit` output and strips the first `parent ` header there (`git.ts:328–342`).
151. It returns the empty tree if that line has no `parent ` header. A named but locally unavailable parent instead produces `MissingHistory` (`git.ts:338–350`).
152. An empty accepted result gives `MissingHistory` in either case: deepen a shallow clone, or choose another base if the repository is not shallow (`git.ts:388–410`).
153. The `--porcelain -z` attempt must fail with a message containing `unknown switch ` followed by `` `z' ``; the fallback uses newline-delimited `--porcelain` (`git.ts:278–295`).
154. Only stdout overflow from the combined listing triggers the split; stderr overflow and other failures do not (`git.ts:424–462; command.ts:29–31`).
155. One outer 120-second deadline covers both the initial listing and the concurrent split fallback, so overflow does not reset the clock (`git.ts:80,424–470`).
156. A flagged path with a live object ID is hidden if that ID differs from the base OID or if the indexed mode/OID pair differs from the base pair (`git.ts:491–523`).
157. A flagged sparse path without a live OID is excluded from `hidden` (`git.ts:509–528`).
158. When the same path appears in the untracked `extra` listing; the tracked deletion is then removed from `gone` (`git.ts:414–422,558–578`).
159. It tests both PR metadata OIDs locally with `hasCommit`, concurrently; the flags do not indicate that `pr` fetched anything (`git.ts:224–225,609–629`).
160. Worktree delegates withholding to imported `isSecret(path)`; its rules are not shown. During traversal, a symlink, missing ancestor, or other non-directory ancestor makes the path below it absent instead of being followed (`worktree.ts:14,132–148,246–261`).
161. `PlatformError` with reason `NotFound` is treated as missing; other filesystem failures are mapped to `UnreadableFile` (`worktree.ts:112–120,222–227`).
162. UTF-8 `symlink -> `, then the link target, then a newline—not the destination file’s contents (`worktree.ts:66–67,100–104,190–194`).
163. UTF-8 `Subproject commit <HEAD>\n` from the checked-out submodule’s resolved `HEAD` (`worktree.ts:158–168,179–187`).
164. A directory is only probed if the path has no trailing slash; a path with a trailing slash falls through to absent. Even an eligible directory needs a `.git` entry and a resolvable `HEAD` (`worktree.ts:158–168,174–198`).
165. `gone` wins: the result is `deleted` before the withholding check (`worktree.ts:246–257`).
166. Only presence/type metadata via `lstat`, not content or a symlink target. An existing regular file or leaf symlink signs as `withheld`; otherwise it signs as `deleted` (`worktree.ts:132–155,237–240`).
167. It hashes the captured entry bytes with SHA-256 and prefixes the hex digest with `<mode>:`; no buffer yields `deleted` (`worktree.ts:128–129,231–234; hash.ts:7–16`).
168. It sorts entries by path before hashing the base and NUL-separated path/signature fields (`worktree.ts:285–294`).
169. The host’s `Plugin.Context`, supplied as an Effect service (`host.ts:1–7`).
170. Each editor receives the prebuilt `editor.add` calls; running `register` and declaring the catalog entries happen before that repeated step (`tool.ts:198–220,240–260`).
171. A ref-backed map of declarations keyed by tool name, storing name, harness flag, and lockdown agent list (`tool.ts:56–91`).
172. `gate.admit()` runs first, before permission assertion and the body (`tool.ts:222–237`).
173. The string `seal` value, or `"*"` if absent or not a string, followed by string paths returned by the tool’s `files` selector (`tool.ts:148–161,227–235`).
174. The registered `spec.execute(value, context, name)` performs the application work and supplies the returned result (`tool.ts:222–237`).
175. The adapter leaves existing `Tool.Error`s alone and wraps other typed errors in `Tool.Error` using their message (`tool.ts:129–132,243–247`).
176. It preserves the command definition and gates execution with `gate.admit()` before calling the original callback (`tool.ts:165–169`).
177. `Gate.serving()` decides; false skips the body. The Station-backed Gate uses the Station’s active lease disposition (`tool.ts:176–190; station.ts:1312–1316,1368–1375`).
178. The adapter’s captured Effect context, `R | Host`, is provided to the body (`tool.ts:138–142,176–187`).
179. The outermost adapted hook installs one absolute 10-second deadline. Nested hooks reuse it, and each bounded wait gets only the remaining time (`mailroom.ts:84,109–123,129–149; tool.ts:179–190`).
180. It re-fails with only the interruption reasons, discarding other reasons in a mixed cause (`error.ts:20–30`).
181. It logs a warning with the hook name and formatted cause, recovering the failure (`error.ts:20–33`).
182. `running`, with the original session record, on either timeout or typed failure of the quiet probe (`host-record.ts:27–43`).
183. After a successful quiet probe, it fetches and uses a fresh session record by ID (`host-record.ts:46–69`).
184. A fresh idle stamp qualifies if fresh busy is absent, precedes idle, or equals idle **and** is unchanged from the original busy stamp (`host-record.ts:31,46–60`).
185. It is `orphaned` if the fresh busy stamp equals the original busy stamp, including when both are absent (`host-record.ts:31,47–69`).
186. It is `running` with the fresh record (`host-record.ts:63–69`).
187. Only `idle` exposes the timestamp as `at`; `idleAt` extracts it as an option (`host-record.ts:50–69,81–84`).
188. `turns` keeps only messages whose type is `"idle"`, in input order (`host-record.ts:112–119`).
189. `JSON.stringify([ref.directory, ref.workspaceID ?? ""])` (`host-record.ts:8–9`).
190. The Node implementation of `ProcessIdentity.isAlive` calls `process.kill(pid, 0)` (`process-identity.ts:7–27`).
191. Only `ESRCH`; other errors are treated as not proving the PID gone (`process-identity.ts:4,8–17`).
192. A UTC datetime encoded as a string, via `Schema.DateTimeUtcFromString`; this source does not specify a more exact textual grammar (`stored.ts:9`).
193. It sorts the field definitions lexicographically by key before reconstructing the fields object, giving record encoding a consistent field-definition order (`stored.ts:15–21`).
194. It preserves a leading BOM as `U+FEFF`: the UTF-8 `TextDecoder` is configured with `ignoreBOM: true` (`utf8.ts:1–4`).
195. A hexadecimal SHA-256 digest string; string inputs are first UTF-8 encoded (`hash.ts:7–16`).
196. A string starting with `ses`; no underscore or suffix format is required by this schema (`host-id.ts:8–15`).
197. A string starting with `msg_`; no further suffix format is required (`host-id.ts:18–22`).
198. Any string, branded `Tool.CallID`; there is no prefix or other format check (`host-id.ts:25–27`).

Source only; no runtime behavior or out-of-directory imports were checked.
