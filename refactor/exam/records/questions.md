# Records cold-read exam

Use only the Records packet. For a capability implemented elsewhere, describe what the Records caller passes to it and what it does with the result, not how the provider works.

1. How does `StateRoot` choose a directory? What roots does `ServerLease.acquire` try, in what order, and how does it handle refusal or failure after an earlier grant?
2. Which filesystem operation grants a lease? How does placement judge an incumbent, what does it retry, and what does a successful heartbeat change?
3. Trace the holding machine from placement through heartbeat, detected loss and release. How does `RELEASE` behave in each nonfinal state?
4. What does a second module copy find in the registry? Who owns the holding scope, how are users retained and released, and what completes `lost(grant)`?
5. Where is the pair commit point? What does a reader see before and after it, including when canonical apply fails? What does recovery write, in what order, and which subsequent operations invoke it?
6. What is the `Records.commit` write priority and return value? When is a failed creation kept? What does filing write, how is unfinished filing work discovered, and what clears it?
7. What makes up a store version? How does `open` use it, and when does retention keep or remove a directory?
8. What do the export tools return and what does the slash command invoke? How is the listing paginated? What is passed as the quiesced body, and what work runs only after it succeeds?
9. Which record artifacts and session data enter the export? What checks accept the session data? How are missing data represented and when does the final ZIP become visible?
