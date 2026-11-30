# Records scoring key

Award one point per numbered fact stated, accepting equivalent wording. Evidence paths are relative to `packages/opencode-directorate/src/records/`.

## 1. State root and lease scope

1. A nonempty `DIRECTORATE_STATE_DIR` wins (`state-root.ts:25–47`).
2. Otherwise the default uses `XDG_STATE_HOME/opencode-directorate` before a home-based path (`state-root.ts:8–23`).
3. The home-based path is `.local/state/opencode-directorate` under `HOME`, falling back to `USERPROFILE` (`state-root.ts:8–23`).
4. No available root fails the layer (`state-root.ts:36–47`).
5. The resolved default root, when available, comes before the resolved selected root, even with a custom root (`lease.ts:421–434`).
6. Equal resolved paths are acquired only once (`lease.ts:427–433`).
7. Refusal or error closes the acquisition scope so earlier grants are released (`lease.ts:707–766`).

## 2. Lease file

1. Placement wins by hard-linking a fully written temporary sibling into `server.lease` (`lease.ts:52–53,525–553`).
2. Unparseable incumbent text is reclaimable (`lease.ts:462–470`).
3. Staleness is mtime age strictly greater than 90 seconds (`lease.ts:58–59,462–470`).
4. A fresh foreign host refuses placement without a local PID probe (`lease.ts:472–481`).
5. A same-host incumbent naming this PID is reclaimable (`lease.ts:478–482`).
6. A same-host incumbent naming a dead PID is reclaimable (`lease.ts:478–482`).
7. A live same-host incumbent with another PID refuses placement (`lease.ts:478–483`).
8. Only contention is retried (`lease.ts:549–572`).
9. Placement makes at most three attempts (`lease.ts:61–62,569–572`).
10. A matching heartbeat updates mtime, not payload (`lease.ts:574–591`).

## 3. Holding machine

1. Placement starts in `placing`; `RELEASE` there records intent without leaving the state (`lease.ts:218–265`).
2. Successful placement enters `holding`, or `releasing` if release was requested (`lease.ts:250–252`).
3. Incumbent refusal ends in `refused` (`lease.ts:242–245`).
4. Unplaced outcome or placement invocation error ends in `failed` (`lease.ts:246–258`).
5. `holding` starts a beat after 15 seconds (`lease.ts:55–56,194–197,234–237`).
6. A true beat or invocation error returns to `holding` (`lease.ts:223–230`).
7. A false beat enters `lost`, whose entry invokes the loss notification (`lease.ts:223–243`).
8. Release in `holding` or `beating` enters `releasing`, leaving any running beat (`lease.ts:223–237`).
9. While vacating in `releasing`, repeated `RELEASE` is consumed (`lease.ts:270–280`).
10. Either completion or error of vacate ends in `released` (`lease.ts:270–280`).

## 4. Reload and loss

1. The global registry uses the versioned `lease@1` symbol and PID plus resolved-root keys (`lease.ts:394–419,421–434`).
2. Shared holdings expose `onLost`, `ready`, `release`, `released`, `retain` and `token`, not the actor itself (`lease.ts:309–388`).
3. A holding runs in an independent scope created by its owning copy (`lease.ts:653–689`).
4. A nonlast release decrements the count without sending `RELEASE` (`lease.ts:342–349`).
5. Final release synchronously fences further retains and forgets the registry entry before sending `RELEASE` (`lease.ts:349–364,371–388`).
6. A caller that finds a holding it cannot retain waits for termination before attempting fresh placement (`lease.ts:707–732`).
7. Registering `lost` under a mismatched composite token completes immediately (`lease.ts:785–800`).
8. A matching `lost` subscription completes on detected loss (`lease.ts:321–336,616–627,785–810`).
9. Normal release does not complete an already registered loss subscription (`lease.ts:341–364,616–627,785–810`).

## 5. Pair journal

1. Whole-file rename of `commit.json` is the pair commit point; until then an existing pair remains authoritative (`repository.ts:131–153,543–559`).
2. A published journal supplies both texts in preference to the canonical files, even after a failed canonical apply or retirement (`repository.ts:260–303,328–357,543–559`).
3. Reads do not settle the journal (`repository.ts:289–303,328–357`).
4. Apply replaces `ledger.json` before `seal.json` (`repository.ts:275–280`).
5. Apply removes the journal only after both canonical replacements (`repository.ts:275–280`).
6. Single-file save settles a pending journal before replacing its target (`repository.ts:282–288,314–325`).
7. Filing settles a pending journal before publishing its own files (`repository.ts:567–574`).

## 6. Commit, creation and filing

1. Commit selects report, pair, ledger, seal, then no write, in that order (`repository.ts:599–614`).
2. Commit returns a store version sampled after the selected write, including the no-write case (`repository.ts:599–614`).
3. Failed creation preserves the directory if either the seal or pair journal exists (`repository.ts:444–469`).
4. Filing writes the owed marker before the report, and the report before the reported seal (`repository.ts:567–574`).
5. `owedEpilogues` selects IDs by marker existence, not by reported status (`repository.ts:579–591`).
6. `epilogueDone` removes the marker (`repository.ts:575–578`).

## 7. Version, open and retention

1. A version compares the seal, journal and ledger stat stamps (`repository.ts:97–123,359–396`).
2. Each stamp uses inode, mtime and size (`repository.ts:359–377`).
3. A missing file has a null stamp; other stat failures are not turned into null (`repository.ts:359–377`).
4. `open` reads seal and ledger between before and after version samples (`repository.ts:406–416`).
5. A mismatch retries up to three attempts total (`repository.ts:398–430`).
6. Exhaustion returns the last read with its after-version (`repository.ts:406–430`).
7. Retention first requires a directory mtime strictly older than 31 days (`retention.ts:9–17,47–56`).
8. An observed claim keeps an aged directory (`retention.ts:39–62`).
9. With no `ActiveSeal` service, the claim check defaults to false (`retention.ts:37–45`).
10. Every checked write file must be missing or have an mtime strictly older than the cutoff (`retention.ts:64–82`).
11. The checked write files include `commit.json` (`repository.ts:28–44`).

## 8. Export interfaces and scheduling

1. The slash command invokes `host.session.prompt`, not `exportReview` directly (`export-tools.ts:39–58`).
2. The list tool returns JSON metadata as tool content (`export-tools.ts:14–26`).
3. The export tool returns a local path in its success message, with an unavailable-data warning when applicable (`export-tools.ts:28–37`; `export.ts:318–329`).
4. Listing filters to the resolved repository and its registered worktrees (`export.ts:69–80`).
5. Continuation requires `id < before` (`export.ts:76–83`).
6. A page returns at most 50 entries, with lookahead to decide whether to return a cursor (`export.ts:62–63,76–92`).
7. Active seal is looked up only on the first page and returned only for a matching repository root (`export.ts:85–91`).
8. The body passed to `quiesced` loads the saved seal and copies the selected record artifacts (`export.ts:160–182`).
9. Session CLI collection and ZIP creation run only after that copy succeeds (`export.ts:235–317`).

## 9. Export payload and publication

1. The copy includes only the canonical `seal.json`, `ledger.json` and `report.md` as nongeneration records, not the journal or owed marker (`repository.ts:28–44`; `export.ts:160–176`).
2. It copies existing generation artifacts at or below the saved generation (`export.ts:164–176`).
3. Session IDs are deduplicated across current owner, previous owners, children and non-owner reader receipts (`export.ts:204–216`).
4. A transcript needs successful CLI output that decodes with the requested session ID (`export.ts:104–111,247–269`).
5. A log needs a successful CLI result, without transcript-style decoding (`export.ts:253–281`).
6. The manifest records missing expected artifacts, runs without sessions and per-session errors (`export.ts:35–56,184–204,283–307`).
7. Archive entries are ordinary files and directories; links or special files are rejected (`archive.ts:26–57`).
8. The finished ZIP is hard-linked from scoped staging into the local exports directory (`export.ts:235–240,309–330`).
