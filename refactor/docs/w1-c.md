# Host edge

## Child execution owns its process, not its callers

The runner takes literal argv, a working directory, environment overrides, a deadline, and an optional per-stream byte cap. The platform spawner does not invoke a shell; it ignores stdin, extends the inherited environment and owns the native cleanup (SIGKILL and the one-second force-kill setting). Within its child Scope, the runner concurrently waits for exit and drains each pipe. Exactly the cap is allowed; the runner tests the next chunk before appending it. It never reports a truncated diff as success.

OpenCode's `AppProcess.run` is not exposed to external plugins. Effect's `ChildProcessSpawner.string` would discard the exit evidence and provide no independent pipe caps.

A zero exit returns stdout bytes. A nonzero exit retains stdout bytes and reports trimmed stderr or `exited with code N` if stderr is empty. Platform NotFound has its own classification; other platform failures retain their diagnostics. Overflow identifies the pipe and cap; timeout identifies the elapsed budget in seconds. Neither carries partial stdout. Interruption remains interruption and waits for scoped cleanup.

## Git invocation and history evidence

The runner is not OpenCode's location-bound VCS API. Directorate uses process commands for pinned commits and blobs, rename detection, grep, log and blame, and rejects over-budget patches rather than sealing an empty or truncated patch. Git's environment disables external diff, paging and optional locks and uses literal pathspecs, except that `check-ignore` requires Git's pathname mode. An operation must opt into nonzero exits before their retained stdout can be treated as data.

The strict root read propagates failures. The optional root read uses the C locale and treats only exit 128 with `not a git repository` as absence. Blob reads intentionally treat _any_ exit 128 as absent; other failures identify the path and short revision. The existence and ignore probes return false for typed failures. Linked worktrees retry without NUL terminators only when Git rejects the `z` switch.

An unborn HEAD or parentless commit uses the repository-format empty tree. First-parent lookup reads the commit header, since `rev-list` treats a shallow boundary as a root. Unavailable parent, unresolved ref, missing default branch and missing merge base are not substitutes for a branch tip. The merge-base diagnostic uses the caller's labels when present. GitHub CLI metadata supplies names and commits; two local existence probes say whether those endpoints are fetched. Missing GitHub CLI and malformed metadata produce different messages. Records owns independent transcript and event-log export decisions, not the runner.

## NUL listings and the post-image

The combined listing recognizes `? ` for untracked paths, `S`/`s` for skip-worktree, and lowercase flags for assume-unchanged. `-s` supplies the index mode and object ID before the tab. Only combined stdout overflow allows the two scoped listings to run separately, with independent byte caps under the original listing's deadline. The concurrent tracked diff and the later object comparisons do not use that listing clock.

Each base-tree record is a mode, type and object ID, a tab, then a path. Compare the live hash (as `git add` would record the bytes) and indexed mode/object ID to the base. Empty hash output on accepted exit 128 marks an ordinary path missing, but not an absent sparse-checkout path. Without rename detection, tracked diff records are status/path pairs. A tracked deletion remains gone if its replacement is ignored; an unignored untracked replacement supplies its post-image. Changed names combine both sources and hidden changes, sort them, and remove duplicates. Raw diff status `A/C/D/M/R/T` describes additions, copies, deletions, modifications, renames and type changes; only copies and renames have a source path.

## Working-tree observation and signatures

`Worktree` uses `lstat` on parent components and treats anything below a non-directory or symlink as absent. A file or leaf link is present without a byte read. Only NotFound is absence: other filesystem errors produce an unreadable-file failure. An untracked nested checkout has a trailing slash; only a bare directory is probed for `.git` and HEAD. A checked-out gitlink's bytes are `Subproject commit <head>\n`.

A leaf link's diff bytes are `symlink -> `, its target, and a newline; the Git blob is the bare target. Windows reads the mode from the index, including text checkouts of links. Otherwise an execute bit is an odd digit in one of the last three octal mode positions. An absent path diffs as a plain file. Ordinary signatures use mode and byte hash; the gone set takes precedence over visibility, and withheld paths report presence without reading bytes. The final digest includes the base and every path/signature pair in sorted path order. The shared filesystem fan-out runs at most 16 operations at a time.

## Tool registration and execution

The composition root supplies the activation services; the adapter captures them and the host service, never the host request's service context. The activation's `ToolCatalog` owns declarations until the layer is released. Registration builds and publishes them once; later declarations replace earlier ones by name. A Directorate-namespaced tool defaults to harness participation; a non-harness tool can be called by other agents. Only explicitly listed, recognized agents keep a tool during lockdown, with no exceptions by default.

Tool and hook bodies are Effect generators. The host owns invocation fibers and registration lifetimes; the adapter does not fork detached work or acquire a separate scope.

The retained editor transform installs fresh definitions in registration order on every editor application; definitions belong to the host. Optional inputs are absent keys, not nullable alternatives. OpenCode decodes the tool input before calling the adapter. `ActivationAdmission` waits for readiness and refuses standby and closing calls; the adapter then asserts the registered action, seal or `*`, and each file resource. The domain door can perform additional checks. The tool gets the registered name and returns exactly the model text in `content`; a typed `Tool.Error` keeps its identity and another typed error contributes its message. The slash-command wrapper admits then delegates, without applying tool authorization or translating its error. The adapter also decodes the actor identity from the tool context; `subagent` is the host tool and permission action that starts a child agent.

## Hook admission and failure supervision

Station supplies the admission reference; without Station it always admits and serves. A host hook uses the activation's services and runs only when the activation serves. One inherited or newly created deadline covers serving and the body's bounded waits; the hook wrapper does not enforce a hard whole-body timeout. The body owns its fallback when a `beforeHookDeadline` wait is cut short.

`warnUnlessInterrupted` warns with the complete cause when there is no interrupt; if any reason is interruption, it preserves only the original interrupt reasons and emits no warning. That is distinct from `orWarn`, which logs a typed error and supplies a fallback (undefined by default), or `ignore`, which uses Effect's recoverable-error policy and logs the full cause at the requested severity.

## Session observation and host markers

The host's own record, not model response text, supplies recovery evidence. Only the host knows whether its live process executes the session. Probe for quiet first. Timeout or typed wait failure leaves the original record running; quiet authorizes a new record read and any failure of that read propagates. A restart may leave a start without an end; a newly started turn may also share a millisecond with two earlier turns whose end stamps already advanced. Only an idle observation carries the end. The host reader does not reconcile state: Dispatch, Review and Ship own their respective writes.

Host outcomes succeeded, failed and interrupted are not dispatch outcomes. A user interruption is explicit; an interruption at shutdown can resume. The turn reader selects `idle` messages in input order, not arbitrary messages with an outcome. User messages and actual inbox input are distinct from synthetic notices, markers and wakes.

## Identity and frozen primitives

The host context is the plugin's injected context. Read live locations as `Location.Ref`; the opaque lookup key serializes `[directory, workspaceID ?? ""]`. The same directory can participate in two independent workspace replays. Do not parse old keys to reconstruct a location: persisted strings may be arbitrary and legacy Binding intents may omit one. No process table or plugin installation changes are needed.

Node probes a local process using `kill(pid, 0)` even when no child handle is in scope. Only ESRCH proves absence; success, EPERM and unrecognized probe failures retain the holder. Records owns the lease's host, freshness and reclaim decisions.

The host ID mirrors use `ses` for sessions, `msg_` for messages and inbox items, and no format restriction for tool calls. Already-typed host IDs are accepted as-is. Decode other strings at ingress (`asSessionId` returns none on mismatch). UTF-8 decoding is nonfatal and retains a BOM; SHA-256 hashes exact raw bytes, or the UTF-8 bytes of a string, into hex.

## Stored field order and time

Count is whole and nonnegative, including zero for a region without added lines. `Time` retains UTC's ISO-string wire representation. `EpochMillis` retains the finite numeric domain, including fractions, subnormals, raw negative zero and out-of-calendar-range values. Canonical JSON already spells negative zero `0`. No calendar coercion is made for numeric storage or policy comparisons.

Stored structs write fields in declaration order. When composing field groups, keep their enumerable string keys sorted and the original field schemas intact: ordering is not a reason to replace validation, optional keys, defaults or an outer struct check.

## Verification and contraction

- `4c26277` admits exact command cap, stderr/stdout, timeout/interrupt and cleanup behavior; the workspace key, mixed hook cause, stored order/validation, and UTF-8/hash vectors. The same six tests pass on untouched `sem-base` with a test-only overlay. Mutants change `>` to `>=` at the cap, timeout units, the workspace component, interrupt classification, field sorting and BOM handling. Each fails its intended test.
- `bd5b5e4` preserves both implementations and applies the same 10,000 fixed-seed inputs (`20_261_130`) to each. Child equivalence covers successful bytes, accepted raw stdout for nonzero codes, diagnostic fallback and individual overflowing streams; host equivalence independently varies the prior start, fresh start and fresh end, including absence and equal-time cases. The replacement removes those temporary checks, not the durable exact witnesses.
- The additional durable cases exercise typed wait and fresh-read failures, exit 128 policy, malformed GitHub metadata, and fallback listing just before its deadline. The identical tests pass on `sem-base`; the negatives reclassify wait failure, suppress the fresh-read error, collapse all optional-root exit 128 results to absence, rewrite the PR diagnostic, or extend the outer listing deadline. Evidence is in OpenCode scratch `w1-c.MrWYaD`.
- The tool-error witness compares identity after admission and file authorization; the matched negative always wraps the error. The PID witness probes the running process, then injects ESRCH, EPERM and an unknown error; the negative reports EPERM as gone. Both witnesses pass on `sem-base` and on the lane switch.
- Keep legacy surfaces at their original declaring modules until the consumer migration. `Git` combines legacy operations only for unmigrated callers; `GitCommands`, `GitHistory`, `GitListing` and `GitHub` own the operations. Expose those four layers alongside `Git` until callers migrate, then remove the compatibility service.
- Names are drawn from the [approved internal vocabulary](../audit/approved-vocabulary.md); typed Location lookup keys follow the [value-object ADR](../adr/value-objects.md).

## Private integration with the shared contracts

The root keeps the `ReviewReconciliation.reconcile` capability as the actual callback passed to `Effect.forEach`. It uses the isolated root and narrow Review fixtures from the shared contract history, without adding a second Review family or a test-only production Layer. Dispatch waits on the real `afterHandled` receipt. The older receipt field `settled` remains for unmigrated consumers; neither field is transition admission. The separate process inspection slot `inspect@1.settled` is unchanged.

Production callers now use the separate Git capabilities, typed host observations and location keys, bound tool and hook adapter, and typed child runner. Tests still exercise the retained adapter compatibility entry. Records uses the typed runner without changing the order or independent fallbacks of its CLI exports. Station carries `HostLocationKey` internally and keeps the native string in the process slots; its test-only `layerAt` still accepts arbitrary historical strings. The one `ActivationAdmission` declaration stays in `platform/tool.ts` with the original `directorate/Gate` key; Station supplies it and the settings RPC consumes it.

Later Station, Dispatch, Review, and Records merges should take their own reorganized modules rather than replacing them with this candidate's consumer files. Carry forward the host operation names, exact time comparisons, `afterHandled` at each real waiter, and native process-slot fields. In particular, the optional-root and retained-records Git operations are not interchangeable with the GitHub or listing capability. The control bindings follow the new references; neither the host registration order nor frozen storage has moved.
