# Review bureau snapshot boundaries

## Review views

The Review machine owns snapshot interpretation. `committedSeal` can return no seal even while the local actor is served, including during capture; stream observation omits absent seals. `announced` projects the committed seal identity and window leaf (including overdue); the bulletin suppresses only the same identity and leaf. A test witness alone reads `activeStatePaths`, the dotted leaf paths.

## Launch delivery and origin receipts

`liveReviewLaunches` samples each actor once. Its plain result includes every active local ID even when that review has no launches; remote claimed records are excluded by that full set. `hasLaunchesOf` consumes the existing actor lookup without a second liveness filter.

A launch records its process hint before direct delivery. Direct delivery does not hydrate, claim or queue behind a command; typed delivery failure has no caller-visible error. Origin lookup captures local launch data, consumes the process hint, then looks up the matching local actor. If the local match exists, only the response for this exact request ID can report it taken. It returns absence on a missing/stopped actor or failed receipt rather than using the earlier hint or reading a second snapshot. Without a local match it returns the consumed hint.
