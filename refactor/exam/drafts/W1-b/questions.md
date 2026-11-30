# W1-b: questions

1. **Commands:** What concretely happens on `start`, and who answers/adopts or refuses a tool, command, or hook before lease, during boot, after boot failure, on standby, and on close?
2. **Lease and close events:** What reacts to granted/refused/unavailable acquisition, loss, `location.shutdown`, and host scope close? Which operations wait, what does the 30 s cap bound, and who actually releases the grant?
3. **Stream events:** Who produces `SUBSCRIBED`, `ITEM`, and internal `SHUTDOWN`? What does an item token identify, what admits the next item, and which state sees each event?
4. **Host event writes and answers:** Walk a created event, a deleted event, a foreign shutdown, a duplicate across Locations, and a review share that outlives the tap wait. Who decides, who writes, who acknowledges, and who marks failure?
5. **States:** Explain every Station root mode and the boot, tap and lease submodes. Can the tap be busy while a command is admitted? Can a hook run with a failed boot?
6. **Services and data:** Which capabilities own lease, boot, tap policy, gates, aggregate admission, claim arbitration, notifications, session hints and carry-over? How do a lease token, activation epoch, writer token, tap item token, and replay window differ?
7. **Claim protocol:** Two copies and two askers want one claim. What can each read/write? What changes if an asker interrupts, the thunk rejects, or an old holder releases while its Promise has not settled?
8. **Crash/reload:** What is recoverable after overlapping reload, a dropped stream, an undelivered posted write, and actual process death? Who performs each recovery, and what cannot be recovered from the process tables?
