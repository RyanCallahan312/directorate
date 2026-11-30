# Platform cold-read exam

Answer from executable platform source and cite evidence for each answer. If the source does not establish an answer, say so.

## Mailroom, Pump, and permits

1. Who routes an Office ask for a key?
2. What evidence distinguishes admission of an ask from mere delivery?
3. Who supplies the actual answer to an admitted ask?
4. What does the ask caller wait for after a reply, if its actor is still live?
5. What does a successful tell settle?
6. What happens to tell if its delivery attempt receives an actor-stopped or event-rejected receipt?
7. When can direct send without joining the FIFO?
8. What does direct report if its event is rejected or the actor stops before receipt?
9. What readiness does observe wait for when it acquires an actor?
10. Does observe extend its acquisition deadline to the later snapshot stream?
11. Can actor return an aggregate when its Pump has begun stopping?
12. What local readiness is required for peek to return a snapshot?
13. Which handles does keys enumerate?
14. Who owns accepted post work if the submitter stops waiting for it?
15. What does post pass to its callback?
16. What does waiting on post's settled join?
17. What does Channel own separately from the desk's pending event bodies?
18. What does Channel reply return if the slot was already forgotten or completed?
19. What failure does an ask receive when its command deadline expires before reply?
20. How does external caller interruption differ from ask deadline failure?
21. What failure is used if the writer stops after admission with no reply available?
22. Who implements aggregate hydration on a replacement Pump?
23. What happens to admitted, unanswered work on writer stop: retry it on the successor or settle it here?
24. Which pending commands and lifecycle controls can enter the Pump's FIFO?
25. Which incoming FIFO entry kind can bypass command backlog once the Pump is live?
26. What does CANCEL do to a request still queued?
27. What does CANCEL do during a running freshness or offer step before admission?
28. What does CANCEL do while the Pump waits to reoffer to a busy actor?
29. What does CANCEL do while the Pump waits on an admitted request's answer?
30. What produces END for a Pump?
31. When does latched END take precedence over the FIFO head?
32. What does the Pump do in claiming.asking?
33. What does the Pump do in claiming.waiting?
34. What gates publication of a newly hydrated aggregate?
35. What does live.idle choose when there is no latched END?
36. What does serving.fresh check before a new offer?
37. What does serving.offering attempt?
38. What is serving.waiting waiting for?
39. What does serving.answering race?
40. What does serving.settling wait for?
41. What does yielding do when flush is enabled and the family provides a yield event?
42. What does stopping do to the actor resource and claim, in order?
43. What does stopped mean for the Pump state machine?
44. Where do still-unserved entries go when their Pump stops?
45. What flush policy does queued STEP_DOWN use?
46. What happens on CLOSE while the Pump is still claiming?
47. How does explicit evict ask the Pump to stop?
48. What does activation open mean for command admission?
49. What is activation standingDown doing?
50. What does activation suspended mean?
51. What does activation fenced mean?
52. What does activation drained mean?
53. While a stand-down drain is held, what outcome does SUSPEND → RESUME → SUSPEND specify at its completion?
54. What changes if FENCE arrives before that held drain finishes?
55. What happens to the incumbent's authority if close is still waiting at the 30-second cap?
56. Which scope owns Pump and posted fibers?
57. Which scope keeps the activation machine alive while background drain outlasts close?
58. Which scope retains the server lease beyond a close waiter timing out?
59. When does closing join currently posted work?
60. What does Mailroom's activation drain capability own?
61. What does an Office own that the activation drain does not?
62. What does the Pump desk own that the Channel does not?
63. How widely is keyedLock's semaphore table shared?
64. How widely is processLock's permit shared?
65. If the middle process-lock waiter cancels, when can the waiter behind it acquire?
66. What does Mailroom inspection require of tracked submissions to report settled?
67. What does Mailroom inspection require of the activation itself to report settled?
68. What does Mailroom inspection require of registered probes to report settled?
69. What makes an Office's probe quiet if its Pump has not stopped?
70. Does settled inspection guarantee all posted/detached fibers have finished?

## Station, tap, and process Claims

71. What runtime does Station.start create?
72. What does leasing do?
73. What command does acquiring a grant send to Mailroom?
74. What becomes of a lease-attempt scope when acquisition is refused or unavailable?
75. Where does a refused or unavailable lease outcome route?
76. What does standby do after 15 seconds?
77. What runs concurrently in active?
78. What prerequisite does scanning wait for before calling the supplied boot duty?
79. What does boot.failed do after its retry delay?
80. What distinguishes boot.ready for admission?
81. Which gate outcome do tools or commands get while boot is failed?
82. Which outcome does a tool get if startup still hasn't been decided at the tool deadline?
83. Which error does a standby Gate return when a peer holder is known?
84. Which error does a standby Gate return when the lease was unavailable?
85. Which error does the tool/command Gate use for closing?
86. Can tap processing keep boot-ready tool/command admission from passing?
87. Can a hook be allowed while boot is failed or still scanning?
88. What does the hook Gate return when lease disposition does not arrive before its bounded wait?
89. How does holding identify which lease to watch?
90. What starts deposing?
91. What must the deposing worker finish before it closes the held lease scope?
92. What does the 30-second deposition cap bound?
93. What does draining do to Mailroom?
94. What is Station closed?
95. What stops the tap and boot during host-scope teardown?
96. What determines the standby reason after the deposition worker's bounded join?
97. What event does tap.opening accept, and who produces it?
98. What does tap.marking do for an eligible tap?
99. What event does tap.idle accept?
100.  What does tap.handling do before accepting another item?
101.  What is the role of tap.subscribing?
102.  When and how does tap.backoff return to a subscription?
103.  What does a tap item token index?
104.  What prevents the tap from emitting the next ITEM even if a host chunk is buffered?
105.  What produces the internal SHUTDOWN event?
106.  Which location.shutdown events receive the local-shutdown verdict?
107.  Does a foreign named shutdown pass to live share duties?
108.  When is the parent hint written for a decoded child creation?
109.  When does a processed deletion drop its child-parent hint?
110.  At the precedence check, what does an older registered tap for the same Location skip?
111.  What does a retained duplicate live event ID across two eligible Locations suppress?
112.  What order do the two live share duties run in?
113.  Which capability receives a typed share failure or timeout for reconciliation?
114.  Where does the next tap look for replay payloads after an overlapping same-process reload?
115.  Does owed replay deliver through Ship or the live ID filter?
116.  After stream loss, what substitutes for a saved replay cursor?
117.  What flag does gap receive on the first subscription of a grant versus later subscriptions?
118.  What happens to a gap worker that outlives the tap's opening wait?
119.  What conditions allow the first event to reuse the opening replay window?
120.  Which events does replay put back when a share is interrupted?
121.  What happens to the separate claim-key reconcile mark when an owed-event payload expires?
122.  What survives a real process restart in the process claim, hint, and tap tables themselves?
123.  What identity partitions the tap table for Locations with the same directory?
124.  What does a free, unfenced Claims key return to an acquiring writer?
125.  What does same-holder reacquisition do when unfenced?
126.  During overlapping reload, what does the new activation get when it tries to claim a key still held by the old writer?
127.  What effect does fencing have on a same-holder claim attempt?
128.  How many executions of one retained holder's native handover thunk can simultaneous askers join?
129.  What happens to the holder's native handover if one asker interrupts its wait?
130.  Does a rejected holder Promise transfer a claim?
131.  What protects a successor's pending handover from an older Promise settling late?
132.  Can an obsolete writer token release a current claim?
133.  Which claims can a final drained-epoch releaseAll remove?
134.  What does the change bulletin send to listeners?
135.  What does Claims preserve if compare-drop sees a different seal hint than requested?
136.  How do consumers remove writer carry-over data for a key?

## Host and filesystem edge

137. Who owns the child handle and each pipe's local collection state?
138. What does the runner return on zero exit?
139. What does the runner retain in a numeric nonzero failure besides the code?
140. What happens when one pipe exceeds its limit?
141. What is the runner's deadline outcome?
142. How does caller interruption differ from the runner's own deadline?
143. How is child-process platform NotFound classified?
144. When can an allowed nonzero Git exit return normal output?
145. What is the only typed runner failure rootOption treats as no repository?
146. What typed runner failure does blob classify as absence?
147. How do hasCommit and isIgnored treat typed runner failures?
148. What does revParse report when accepted verification yields empty output?
149. What does head use if its accepted resolution produces no object ID?
150. Where does parentOf read the first parent, rather than trusting shallow traversal?
151. When does parentOf return an empty tree rather than MissingHistory?
152. How does mergeBase handle no result for the fetched tips?
153. What triggers a legacy worktrees listing fallback?
154. What failure triggers split worktree listing?
155. What clock limits the split listing after overflow?
156. Which evidence can make a flagged path with live bytes hidden relative to base?
157. How is a flagged sparse path with no live object ID classified?
158. When does a recreated untracked file cancel a tracked deletion's gone status?
159. How does Git.pr derive its head/base fetched flags?
160. Who decides the working-tree path policy, and what happens below a symlink or other non-directory ancestor?
161. Which filesystem failure is treated as missing rather than unreadable?
162. What bytes does a captured leaf symlink represent?
163. What bytes represent a checked-out gitlink's content?
164. How does Worktree distinguish a directory path that is not eligible for the gitlink probe?
165. What takes precedence when a path is both gone and withheld?
166. What does Worktree read to sign a withheld path?
167. What does Worktree hash for an ordinary readable path signature?
168. How does the Worktree fingerprint stay invariant under reordering of the signature map?
169. What capability does Host provide to platform readers and adapters?
170. What part of tool registration repeats for each editor?
171. What state does ToolCatalog retain?
172. What is the first effect before a registered tool body can run?
173. What resources does the adapter send to the host permission assertion?
174. Who executes the tool's application work and supplies its result after authorization?
175. How does the adapter map a typed tool execution failure?
176. What does the slash wrapper do beyond calling its registered execute callback?
177. Who determines whether an adapted hook body runs?
178. What service environment does the adapter give an admitted hook body?
179. How are bounded waits in nested adapted hooks budgeted?
180. What does hook supervision do with a cause that contains interruption?
181. What does hook supervision do with a cause with no interruption?
182. What does activity report when quiet probing times out or fails in the typed channel?
183. What record does activity use after a quiet probe?
184. With a fresh idle stamp, when is the session classified idle?
185. If the idle conditions fail after a quiet probe, what makes the result orphaned?
186. If the idle conditions fail after a quiet probe and busy changed, what is the result?
187. Which activity variant exposes an idle timestamp?
188. What message selection does turns make from host history?
189. What is the exact serialized Location key?
190. Who performs the local process-liveness probe, and which system call does it make?
191. Which liveness error proves the PID is gone?
192. What is the stored Time codec's wire representation?
193. How does sortedFields affect record encoding?
194. What does the platform UTF-8 decoder do with a leading BOM?
195. What representation does sha256 return?
196. What format does the platform session-ID decoder require?
197. What format does the platform message-ID decoder require?
198. What format does the platform tool-call-ID decoder require?
