# W1-d: questions

1. What directory does `StateRoot` choose, which roots does `ServerLease.acquire` take and in what order, and what happens if a later root refuses?
2. What actually grants the on-disk lease? Which observations make an incumbent reclaimable, and what does a heartbeat modify?
3. Starting in `placing`, trace every state, the effects that leave it, and what `RELEASE` does before placement finishes, during a beat, and during vacate.
4. What does another module copy find in `lease@1`? Who owns the actor, who may retain it, when is it removed, and what completes `lost(grant)`?
5. Where is the pair’s commit point? If a filesystem operation fails before it, between canonical replacements, or at journal retirement, what do reads see and what recovers the store?
6. How does `Records.commit` decide what to write and answer? When does failed creation leave a directory, and how does filing record and clear unfinished work?
7. What do `Records.open`, `StoreVersion`, and retention each check? What happens when `open` keeps racing a writer?
8. What do the two export tools and slash command actually return or call? How is a page selected, and what work runs inside `ActiveSeal.quiesced` versus afterward?
9. Which artifacts and session data enter the ZIP? How are unavailable data represented, and what step makes the final archive visible?
