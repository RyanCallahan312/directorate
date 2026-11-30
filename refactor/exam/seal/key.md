# Seal scoring key

Award one point per numbered fact stated, accepting equivalent wording. Evidence paths are relative to `packages/opencode-directorate/src/`.

## 1. Admission

1. Reported policy is evaluated before either open ToolCall guard (`seal/door.ts:223–255`).
2. Reported default ToolCall is refused with `SealReported` (`seal/door.ts:223–238`).
3. Reported `shown` ToolCall is admitted read-only (`seal/door.ts:223–232`).
4. Open owner-only ToolCall checks session equality first (`seal/door.ts:234–242`).
5. The open lockdown guard refuses catalog-checked tools that are not kept when locked (`seal/door.ts:244–253`).
6. An open ToolCall that passes the guards writes (`seal/door.ts:254–255`).
7. BackgroundWrite writes when open and skips when reported (`seal/door.ts:219–222,258–274`).
8. RecoveryWake writes when open and skips when reported (`seal/door.ts:219–222,258–274`).
9. Takeover writes when open but is read-only when reported (`seal/door.ts:258–274`).
10. ShipLink writes whether open or reported (`seal/door.ts:258–274`).

## 2. Door stages

1. ToolCall load attends the caller; non-tool load goes directly to the store (`seal/sessions.ts:229–247,308–312`).
2. Only ToolCall asks the catalog whether the tool is kept (`seal/sessions.ts:287–299`).
3. The door samples phase at admission after loading (`seal/sessions.ts:287–299,342–343`).
4. Skip returns without running the transition (`seal/sessions.ts:342–347`).
5. Read runs the transition with no-op checkpoint persistence (`seal/sessions.ts:349–357`).
6. Write can persist a checkpoint as a seal revision before the transition returns (`seal/sessions.ts:314–325,349–357`).
7. Final persistence delegates write-admitted revisions to `Records.commit` (`seal/sessions.ts:305–306,364–375`).
8. A write commit returns the supplied revision seal if present, otherwise the loaded seal (`seal/sessions.ts:364–375`).
9. A write commit returns the store's version (`seal/sessions.ts:364–375`).
10. A nonwrite commit returns the loaded seal and no version (`seal/sessions.ts:364–375`).

## 3. Tools and output

1. Diff calls `mutate` (`seal/tools.ts:39–148`).
2. Coverage calls `mutate` (`seal/tools.ts:248–302`).
3. Read calls `sealFor` (`seal/tools.ts:148–177`).
4. Ls calls `sealFor` (`seal/tools.ts:181–192`).
5. Grep calls `sealFor` (`seal/tools.ts:196–221`).
6. History calls `sealFor` (`seal/tools.ts:225–245`).
7. `done` wraps the supplied text as tool `content` (`seal/sessions.ts:613–624`).
8. Open results append a budget line (`seal/sessions.ts:613–624`).
9. Reported results do not append the budget line (`seal/sessions.ts:613–624`).
10. With no caller role, the footer uses Liaison (`seal/sessions.ts:613–624`).

## 4. Association and cleanup

1. A participant is the owner session or a dispatched child with that session ID (`seal/sessions.ts:65–68`).
2. Candidate hints and markers are validated against open participation (`seal/sessions.ts:121–168`).
3. A failed session hint can fall back to the host marker, then parent association (`seal/sessions.ts:139–168`).
4. `active` can scan the store for a dispatched child whose association is otherwise not found (`seal/sessions.ts:170–212`).
5. `hinted` wraps potentially waiting reads with the hook deadline (`seal/sessions.ts:215–227`).
6. `hinted` does not supply a store scan (`seal/sessions.ts:215–227`).
7. Marker removal compares the currently recorded seal ID with the requested ID (`seal/sessions.ts:266–277`).
8. Base release interrupts sessions of outstanding dispatches (`seal/sessions.ts:381–390`).
9. Base release drops only hints naming that seal (`seal/sessions.ts:391–397`).

## 5. Opening and port boundaries

1. `openReview` passes the attempt as part of the body of `Records.create` (`seal/sessions.ts:634–649`).
2. A successful attempt passes both seal and ledger in one `Records.commit` request (`seal/sessions.ts:634–649`).
3. The result includes attempt output, its seal and the returned store version (`seal/sessions.ts:640–649`).
4. `observe` returns a stream, not a one-shot effect (`seal/sessions.ts:541–551`).
5. Each stream element contains a seal and its phase (`seal/sessions.ts:59–63,547–551`).
6. `post` takes a continuation that receives an `Exit` (`seal/sessions.ts:579–589`).
7. `post` returns a handle with an effect named `settled` that can yield output or fail (`seal/sessions.ts:579–589`).

## 6. Capture and freshness

1. Worktree capture resets the snapshot before signing and snapshotting changed paths (`seal/capture.ts:563–597`).
2. Capture selects whole-file geometry for a paths target, diff geometry otherwise (`seal/capture.ts:598–606`).
3. Capture removes a destination snapshot for an excluded rename origin (`seal/capture.ts:607–613`).
4. The patch is written before the closing fingerprint check (`seal/capture.ts:613–637`).
5. Only CaptureDrift retries, twice after the first attempt (`seal/capture.ts:57–73`).
6. Raw/patch disagreement for a commit pair is final rather than drift (`seal/capture.ts:471–489`).
7. Worktree recheck fingerprints against the saved base, not moving HEAD (`seal/ends.ts:272–282,303–319`).
8. A fixed commit keeps its pinned ends (`seal/ends.ts:357–364`).
9. A range re-resolves its refs (`seal/ends.ts:357–364`).
10. An unavailable PR head can return a successful `Current` with `unfetched` evidence (`seal/ends.ts:321–333`).
11. With an available head, unavailable PR base fails if either end moved (`seal/ends.ts:321–343`).
12. An unchanged PR with unavailable base can use the saved base (`seal/ends.ts:335–354`).

## 7. Diff transport

1. The raw NUL records provide file names; assembly does not read names from patch headers (`seal/diff.ts:41–107`).
2. Patch sections are assigned in order (`seal/diff.ts:81–107`).
3. A type change consumes two sections (`seal/diff.ts:33–34,88–107`).
4. Section count mismatch fails decode (`seal/diff.ts:88–94`).
5. The raw codec rejects encoding (`seal/diff.ts:110–117`).
6. Patch coordinates are one-based in the assembled text (`seal/diff.ts:285–315`).
7. Add/delete and change statistics are measured on the original patch before stubbing (`seal/diff.ts:232–283`).
8. Excluded or binary records save a stub instead of original patch body (`seal/diff.ts:273–283`).
9. Non-stub lines are kept verbatim (`seal/diff.ts:277–283`).
10. Nonempty assembled text ends with a newline (`seal/diff.ts:337`).
11. Path exclusion recognizes secrets, lockfiles and generated or minified artifacts (`exclusions.ts:17–37`).
12. Assembly checks both the current and old paths for exclusion (`seal/diff.ts:273–283`).

## 8. Content, quote and evidence

1. Old side reads the pinned base blob (`seal/content.ts:39–50`).
2. Commit new side reads the pinned head blob (`seal/content.ts:51–57`).
3. Worktree new side uses the snapshot when present (`seal/content.ts:59–67`).
4. A worktree deletion or recorded signature without a snapshot does not fall back to base (`seal/content.ts:59–75`).
5. Otherwise unchanged worktree content falls back to base (`seal/content.ts:69–75`).
6. Only new-side misses not listed as deleted or captured files can reach installed fallback (`seal/content.ts:205–224`).
7. Installed fallback requires an in-repository resolved path (`seal/content.ts:160–171`).
8. Installed fallback requires a recognized dependency path both before and after resolution (`seal/content.ts:156–159,173–177`).
9. Installed fallback requires the resolved repository path to be ignored by Git (`seal/content.ts:179–185`).
10. `readable` withholds direct secrets on both sides (`seal/content.ts:32–37,196–203`).
11. Recorded secret-derived destinations are withheld on new only unless independently secret (`seal/content.ts:20–37`).
12. Quote matching requires at least one complete normalized line with eight non-space characters (`seal/content.ts:240–241,276–315`).
13. Quote search tries offsets `0, +1, -1, +2, -2, +3, -3` in order (`seal/content.ts:317–330`).
14. Evidence tries old after new is missing, withheld or too short for the span (`seal/content.ts:384–410`).
15. Double evidence rejection reports the new-side reason (`seal/content.ts:399–407`).
16. Actual read errors propagate rather than becoming rejected evidence (`seal/content.ts:117–129,384–420`).

## 9. Selection, paging and carry

1. Region IDs take precedence over a file selector (`seal/coverage.ts:64–80`).
2. With neither selector, selection targets unfinished work for that reader (`seal/coverage.ts:64–82`).
3. Selection uses a 600-line chunk limit with a first-region exception (`seal/coverage.ts:9,84–100`).
4. Render budget uses UTF-8 bytes and lines, not character count (`seal/views.ts:37–74`).
5. Open continuation uses the saved reader offset (`seal/views.ts:291–305`; `seal/tools.ts:62–72`).
6. Reported `from` requires exactly one region and is translated from one-based to zero-based (`seal/tools.ts:62–95`).
7. A missing region has no receipt update (`seal/coverage.ts:103–118`).
8. A partial display updates an offset without recording completion (`seal/region.ts:110–126`).
9. `reviewed` without any reader receipt is coerced to `skimmed` (`seal/coverage.ts:121–144`).
10. Complete display records the reader's receipt (`seal/region.ts:118–126`).
11. Owner-read counts as observed only absent a disposition; a `reviewed` disposition counts independently (`seal/region.ts:102–107`).
12. Carry requires equal nonempty-key multiplicities (`seal/coverage.ts:147–179`).
13. Carry pairs occurrences in order before applying the keep filter (`seal/coverage.ts:162–179`).
14. Carry transfers coverage marks without copying old offsets (`seal/region.ts:133–141`).

## 10. Primitive boundaries

1. Tool paths are trimmed and normalized lexically using slash-separated segments (`seal/repo-path.ts:5–30`).
2. Absolute or escaping paths fail normalization (`seal/repo-path.ts:9–30`).
3. Scope can decode the repository root to empty, but file path cannot (`seal/repo-path.ts:32–59`).
4. `LineRef` requires positive ordered bounds (`seal/repo-path.ts:61–111`).
5. `LineRef` re-encodes a single-line reference as `path:n` (`seal/repo-path.ts:61–111`).
6. Marker extraction finds the first word-bounded match of the ID pattern (`seal/seal-id.ts:5–23`).
7. The seal schema spreads its groups into flat root fields and passes them through `sortedFields` (`seal/record.ts:65–80`).
8. The JSON encoding uses two-space indentation (`seal/record.ts:158`).
9. The root reapplies window validation after composing the fields (`seal/record.ts:65–80`).
10. Stored file paths use the plain string schema rather than `RepoPath` (`seal/region.ts:145–155`).
