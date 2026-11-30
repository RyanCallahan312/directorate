# W1-d: scoring key

100 points; grade fact groups independently. These answers require only executable code and service signatures in the records slice.

1. **8** — custom then XDG/HOME/USERPROFILE, error if none (3); default first, resolved and deduplicated (3); later refusal/error closes acquisition scope (2).
2. **10** — complete temp payload + exclusive link, bounded retry (3); malformed, strictly stale, same-host self/dead PID vs fresh foreign host (5); mtime refreshed, not payload (2).
3. **16** — placement outcomes including unexpected failure (4); release during placement defers without aborting (3); holding timer and beat true/error/false branches, loss action (5); release cancels beat by leaving it, vacate ends released on success/error, repeated release consumed (4).
4. **14** — symbol, PID/root key, six thunks, creating copy’s own scope (6); synchronous last-release fence/forget and stale-reference wait (5); token mismatch or loss notification, not a normal-release broadcast (3).
5. **14** — journal rename is commit point (4); before it old pair, after it journal shadows both files through all apply failures (5); replay ledger then seal then retire; settle before single writes and no repair on read (5).
6. **10** — report/pair/ledger/seal/no-write priority and returned post-write version (4); failed create retains seal or journal (2); settle then marker/report/seal, scan marker and remove through `epilogueDone` (4). No need to name the external recovery implementation.
7. **8** — three equality stamps, before/after and up to three reads with last-read fallback (4); old directory, optional claim check, and final write-file age checks including journal (4).
8. **10** — command prompts; tools return metadata JSON or path/warning (3); roots, strict cursor, 50/lookahead, active first page (3); port holds only record copy; CLI and ZIP afterward (4).
9. **10** — allowlisted records and existing generations ≤ committed; no private journal/marker (3); deduped owner/previous owner/child/non-owner reader sessions, transcript identity check and log command success (3); manifest accounts for missing data; scoped staging, regular entries, finished ZIP hard-linked locally (4).
