# Records ownership and preservation

## Actual scopes and cleanup

| Owner | Captures and lifetime | Cleanup |
| --- | --- | --- |
| Record file access | `FileSystem`, `Path`, resolved `StateRoot`, and the scoped replacer, captured at layer construction; no review lock or per-review mutable state. | Each replacement owns a temporary sibling directory on the target filesystem; its scope closes after rename or failure. Each creation owns its directory until the caller body exits; on failed exit it removes only a directory with neither a canonical seal nor a committed journal. |
| Pair journal | Durable `commit.json` in the review directory; independent of either canonical file and any activation. A caller's serialized Review writer owns sequencing, not the journal or filesystem service. | Apply ledger, apply seal, retire journal. Reads never retire it; a single-file writer, filing writer, or quiesced copy first applies pending journal. A new pair can supersede an old pending journal without applying the old one. |
| Filing | Durable owed marker, report and reported seal are separate ordered writes; report publication is not pair-atomic. | Record discovery sees the marker independently of seal status; Review decides which reported seals to recover. The marker is cleared only when Review acknowledges epilogue completion. |
| Store version | Three per-call stat observations. Missing is a null **stamp**; an existing file with no reported mtime still has its own stamp. | No state or ownership transfer. Comparison establishes equality only; conflicting observations trigger bounded rereads, not a consistency guarantee. |
| Retention sweep | Filesystem and record discovery are layer dependencies. Clock sample, observed claim and subsequent file evidence belong to a single sweep. | Resolve `ActiveSeal` when sweeping to avoid a layer cycle. A claim keeps the directory but an unclaimed observation does not reserve deletion; then only missing or strictly older write evidence permits recursive removal. |
| Export | Staging paths, selected roots, artifact names and deduplicated session IDs belong to one request. Quiescence is a wait against the Review family, not ownership of Review. | The copy finishes before CLI collection or compression starts; completed ZIP is hard-linked out of scoped staging. Staging is reclaimed on success, failure, or interruption; published links survive staging cleanup. |
| Lease acquisition | The caller's parent scope owns a forked acquisition scope, acquiring deduplicated resolved default then selected root. Every joined holding that succeeds registers a release there. | Failure or refusal closes the acquisition scope, releasing earlier roots; successful acquisition is released on parent close. |
| Holding creator | One independent scope and Effect actor per placed root. Root/token are needed across placement, beat and vacate; terminal placement evidence answers the initial opener. Loss listeners and matching-registry identity belong to the creating holding, not a caller activation. | Last release synchronously fences retains and forgets only that holding before sending `RELEASE`; then waits for termination and closes the holding scope. Detected loss forgets and drains listeners. `lost` registrations own their individual unsubscriptions. |
| Native lease registry | Process-lifetime `lease@1` slot, lazily found or installed with `Reflect.set`. `${pid}:${resolvedRoot}` maps to six native thunks: `onLost`, `ready`, `release`, `released`, `retain`, `token`. | No actor, Effect, Scope or class crosses copies. Forget removes one matching entry, not the global slot. Retain and the last-user fence are synchronous and run against the creating copy, independently of asynchronous machine events. Normal release does not complete an already-registered loss subscriber. |
| Lease file | Temporary sibling and final `server.lease` are on the same filesystem. The hard link is the grant; stored `acquiredAt` is not a liveness signal. A heartbeat updates mtime only. | The temporary sibling is scoped. Reclaim and vacate check the incumbent text before removing; an unreported mtime reads as recently refreshed, whereas a missing file is no incumbent. |

## Retention protocol

Start with known directory mtime strictly more than 31 days old. A directory without a readable mtime does not qualify. Sample `ActiveSeal.claimed` after the directory check, before inspecting the canonical records and journal for intervening writes. This is an observation, not a reservation: a writer may appear after the query. Resolve the port at sweep time to avoid depending at construction on a Review provider built from Records; when absent, use the same age rules without a claim check. Every write-evidence file must be missing or have a reported mtime strictly before the cutoff. Unexpected stat errors do not authorize deletion.

## Retention cutoff admission

`records-fixes.test.ts`, **retention keeps write evidence with an unreported mtime or at the exact cutoff**, passed against untouched `sem-base` (`e6e803f`), with only the new test supplied. Two independent one-site mutants of `retention.ts` exited 1 at the named assertions:

| Mutation | Caught by |
| --- | --- |
| File age check `< cutoff` → `<= cutoff` | `equality does not make a write old` |
| Treat `Option.none()` mtime as permitting removal | `unknown mtime does not mean missing file` |

Reproduce with `node --test --test-name-pattern='unreported mtime' packages/opencode-directorate/test/records-fixes.test.ts`. The passing test also checks that earlier known mtime allows removal, with the same directory and otherwise missing evidence.

## Records read admission

`records-journal.test.ts` ran these three new witnesses against untouched `sem-base` (`e6e803f`), then ran each check against a separate one-site mutation of the base repository:

| Witness | Mutant | Expected failure |
| --- | --- | --- |
| `load and open keep a stored seal's embedded identity rather than the directory identity` | Filter the already-decoded seal with `seal.id === id` in `load`. | Typed `SealNotFound` at key A, although A stores a valid seal B. |
| `version distinguishes a missing file, unreported mtime and other stat failures` | Return null rather than a `FileStamp` when `Option.isNone(info.mtime)`. | `observed.seal?.mtime` becomes undefined instead of null. |
| `open returns the third read and its after-stamps when every attempt races a write` | Use `times: 0` in the open repeat. | Observed exactly one read, not three. |

The positive additionally checks that non-missing stat errors are returned, and that the exhausted read carries the third iteration's after-version. Reproduce with `node --test --test-name-pattern='embedded identity|unreported mtime|third read' packages/opencode-directorate/test/records-journal.test.ts`.

## Lease observation admission

`records-lease.test.ts`, **an existing lease with unreported mtime is fresh, not absent or as old as its payload**, passed on `sem-base` with a fresh foreign holder under fake filesystem mtime and clock. The one-site mutant `onNone: () => decodeLease(text).valueOrUndefined?.acquiredAt ?? now` in the read fallback failed the assertion that the lease's owner is held elsewhere. The positive also checks actual refusal without probing the foreign host's PID, then `None` after file removal. Reproduce with `node --test --test-name-pattern='lease with unreported mtime' packages/opencode-directorate/test/records-lease.test.ts`.

## Export copy admission

Both new cases in `records-fixes.test.ts` passed on `sem-base` and failed on exact, independent one-sided mutants of `export.ts`:

| Witness | Mutations | Assertion |
| --- | --- | --- |
| `the export copy excludes journal and epilogue records even when present` | Allow `commit.json`, then in a separate run allow `epilogue.owed`, in the canonical artifact predicate. | Unexpected entry `seal/commit.json` or `seal/epilogue.owed`. |
| `copying a saved snapshot rejects symlinks instead of following them` | Use `fs.stat` instead of `fs.lstat` in `copyArtifact`. | `copying a symlink must fail`. |

The quiescence fixture deliberately runs without the real provider's journal settle so the test checks the copy's own allowlist. Reproduce with `node --test --test-name-pattern='excludes journal|rejects symlinks' packages/opencode-directorate/test/records-fixes.test.ts`.

## Record file replacement

An individual record replacement is a write to a payload in a scoped temporary sibling, followed by one same-filesystem rename. Callers choose the scratch prefix and file mode. A reader can observe old or new text, but not a partially written payload. The replacement scope owns scratch cleanup. Settings uses the same replacer without a records-layer dependency. The file replacement guard checks canonical, private, complete outputs and cleanup.

## Store version and open

`StoreVersion` is equality over three independent stat observations: `commit.json`, `ledger.json`, and `seal.json`. A stamp includes inode, modification time, and size, without reading the file. It is null when the file is missing, but an existing file can have an unreported inode or mtime. Unexpected stat failures propagate. Whole-file replacements make changed observations visible to a writer even if the new text has the same size; this is not an ordered revision or a proof of unchanged contents.

`open` samples before and after reading the seal and optional ledger. It retries unequal observations up to three attempts total and returns the last read with its after-version if none agree. `load` and `open` keep the embedded seal identity; neither rewrites it or rejects it merely because it differs from the directory key.

## Export copy and archive publication

The body given to `ActiveSeal.quiesced` loads the saved seal and copies committed artifacts: the canonical seal, ledger and report, plus existing generations at or below the saved generation. Do not invent missing artifacts or include recovery markers and later captures. A failed quiesced copy prevents any CLI or ZIP work. Once the copy returns, the writer is free; the two slow steps run outside quiescence. Don’t treat `owner` reader markers as session IDs: current and former owners are collected separately, then combined and deduplicated with child sessions and non-owner reader IDs.

Both stages reject links and special files; regular files and directories remain distinct ZIP entries. An invalid artifact fails with its path; a ZIP encoding error or expiration fails with the existing archive diagnostic. The complete ZIP is linked from scoped staging only after the manifest and sink finish. The CLI and ZIP have separate deadlines. The §4.2 archive driver compares raw binary bytes and directory entries, rejects duplicates, and opens the central directory as well as streaming the entries.

## Pre-switch comparison

The pending journal and lease replacements were run in an isolated candidate overlay with the required binding changes, before switching this lane. No previous-release binding or stored fixture was edited.

| Comparison | Evidence |
| --- | --- |
| Incumbent judgment | 10,000 observations with seed `0xe2b283f4` through the real old and candidate `ServerLease.holder`. Includes missing files, unreported mtimes, equality and neighboring ages, future mtimes, fractional clocks, arbitrary holder host/token strings, finite legacy epoch extremes, login identity and PID outcomes, and invalid records. Public holder results agree. |
| Pair journal | 10,000 commits with seed `0x67b848a2` through the real old and candidate `Records.commit`. Compare ordered canonical renames and journal retirement, bytes for every write, and the final returned version. Mix all revision branches, an existing or missing pending pair, empty and nonempty report bodies, and different seal generations. |
| Placement release | Held placement and held vacate via `Deferred`: `RELEASE` leaves the one placement running, takes the successful placement directly to vacating, consumes a repeated release and vacates once. Passes on `sem-base` and candidate; mutant `placing.RELEASE → releasing` fails `release must not leave the active placement`. |
| Process overlap | Run the real two-module reload suite against `sem-base`: reference-first and candidate-first both pass. A separate same-runtime native probe checks all six native thunks, the `Reflect.set` property flags, unchanged token/bytes when the creator closes, synchronous fence and forget before held vacate, a native `released()` still pending until vacate and no loss callback on normal release. |
| Canonical bytes | §4.2 baseline/candidate driver passes 6/6: both codec directions, all interrupted-journal recovery schedules, finite epochs and actual live foreign leases, ZIP raw bytes/paths/types, and a central-directory open. Release/candidate is checked independently by `test/contracts.test.ts`. |

The temporary runner is `w1d-native-equivalence.mjs` in the wave scratch directory (SHA-256 `fff1622779d3152b835499d14b8f0b9b01827223aaf17572040f3e55f30167d2`), with `w1d-overlay-equivalence.log`, `w1d-draft-placement-negative.log`, `w1d-draft-wire.log` and `w1d-real-overlap.log`. For the comparison, place a copy of the runner in the candidate package root and run `node w1d-native-equivalence.mjs` from there. Set `W1D_BASE_RELEASE_MUTANT=1` for the one-sided placement negative. The runner stages historical source beside the candidate to use the same installed runtime, then removes staged files in its finalizer. The oracle's deep run and cold-read grading belong to the coordinator's integration gate.
