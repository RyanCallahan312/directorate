# W1-a: questions

Give the examinee only the lane’s source with comments stripped and the questions below. No docs, charts, tests, history, or answer key. Score 20 one-point items; pass at **18/20**. Accept equivalent names. For command questions, identify router, writer, answer path, and recovery owner wherever applicable. For state questions, explain meaning, not just names.

1. What does an `ask` wait for, and how does it recognize admission?
2. What does `tell` guarantee, and what can `direct` do that `tell` cannot?
3. How do `observe`, `actor`, `peek`, and `keys` differ in what they may start or return?
4. Who owns a `post`, what does its callback receive, and what is a wait on `settled`?
5. Who writes aggregate data, who supplies the answer, and who recovers after a crash or handover?
6. What does timeout versus caller interruption versus writer stop look like to an asker?
7. What are all sources of Pump queue entries, and which can bypass FIFO?
8. Trace `CANCEL` while queued, in a pre-admission wait, and after admission.
9. What produces `END`, and when can it stop the Pump?
10. Explain both claiming states and the hydration gate.
11. Explain `live.idle` and each serving substate.
12. Distinguish yielding, stopping, and stopped. Where do pending entries go?
13. What changes when `STEP_DOWN` rather than `CLOSE` initiates stop? What does explicit eviction change?
14. Name and explain every activation state.
15. Trace `SUSPEND → RESUME → SUSPEND` while drain is held, then explain what `FENCE` changes.
16. What must happen before a successor can become writer? Does the 30-second close cap change that?
17. Who owns `root`, activation lifetime, and after-drain resources? When does shutdown wait for posted work?
18. What does each runtime service or capability own: Mailroom, Office, Pump desk, activation drain capability, Channel, and Claims?
19. What differs between local and process keyed permits? What happens to a cancelled middle waiter?
20. What does inspection’s quiescence probe check, and what does it not promise?
