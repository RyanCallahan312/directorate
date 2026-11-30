# Seal cold-read exam

Use only the Seal packet, including `exclusions.ts`. Explain what Seal passes to another slice and what it does with the result, not how the provider implements it.

1. What order does `admit` use for ToolCall checks? How do the other writers behave on open and reported seals?
2. What does loading do differently for a ToolCall? When and how are admission facts gathered? Which admissions run the transition, persist checkpoints, or persist a final revision? What does final commit return?
3. Which registered tools call `mutate` and which call `sealFor`? How does `done` turn view output into the tool result?
4. What makes a session a participant? How does a base session lookup recover an association, and how do `active` and `hinted` differ? What does `removeMarkerIf` check and what does `release` clean up?
5. What work does `openReview` pass to `Records.create`? What does it commit and return? What do the `observe` and `post` signatures expose, without assuming how they are implemented?
6. In what order does worktree capture generate artifacts and check drift? What is retried? How do rechecks differ for worktree, fixed commit, moving range and unavailable PR ends?
7. How does `RawDiff` associate file identities with sections? What does it reject? How does assembly derive positions and decide what text and statistics to save? Which categories of paths are excluded from patch content?
8. What are the sealed old/new source rules and the conditions for live fallback? How do path and lineage withholding apply? How do a quote and an evidence reference qualify, and when does evidence fall back or propagate failure?
9. How are region selection, page size and continuation determined? What earns a receipt or coerces a disposition? How do duplicate keys and offsets behave on carry?
10. How do `RepoScope`, `RepoPath`, `LineRef` and SealId extraction treat their inputs? How does `SealJson` combine and encode its fields, and what validation does that combination retain? Do stored file paths use the same schema as tool paths?
