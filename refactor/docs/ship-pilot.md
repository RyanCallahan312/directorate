# Ship pilot

## State data and the Office

| Root fields | Who reads them and why they outlive one state |
| --- | --- |
| `accepted` | The Office correlates admission to its request. Admission is not a reply. |
| `inbox`, `job`, `kinds` | Progress selects and serves jobs; the Office hands off an ordered replay without request IDs. The inbox also drives deletion preemption. |
| `cancelled`, `yielding` | Root admission records cancellation or yield while any job runs. Progress consumes them at the latch or when it rests. |
| `attachPending`, `due` | Progress and watch share the work still owed; a gap can mark work due during any job. |
| `fromAgent`, `now` | Progress carries what the load observed into later transitions. Neither substitutes for new I/O. |
| `owned`, `run`, `sessionID`, `ship`, `version` | Progress, render, and watch share location and run authority and the session's last adopted ship. The Office uses that view when the lockless storage read is unavailable. The write version prevents an older completion overwriting the newer view. |
| `renders`, `rulings`, `sending` | The parallel render and progress regions exchange queued renders, verdict jobs, and the admission guard. Render must still serve reentrant requests during submission. |

An inquiry's `{ at, id, ship }` is fixed for the lifetime of `inquiring`. Entry creates it and the invoke receives it as state input, not a new root field. It is discarded on exit.

The first command read decides whether to act, inquire, or refuse. The loading state chooses the inquiry and refusal targets and restores immediately when the load already answered. The remaining routing helpers are unchanged.

Office hydration acquires the actor before registering the handover finalizer, so that finalizer sees the live actor before shutdown. The earlier storage-join finalizer runs after the actor stops and before the claim is released. No snapshot is persisted: the handover contains just the old `inbox` and `kinds` wire fields. Only a job still in `loading` can be replayed first; host hooks lose their old request IDs, commands and seal callers are not replayed, and a job interrupted after `loading` owes reconciliation.

## Deletion before the next job

The `live` handler admits `DELETED` without replacing the active job. In `progress.preemptible`, the parent's `always` transition exits the current wait and enters `abandoning`. Its entry enqueues the superseded reply for the original job; its eventless exit clears that job and goes through `restore`. At rest, yield still wins over starting another job, including deletion. Otherwise deletion is taken before render verdicts, FIFO jobs, and reconciliation. Only `loading` proves no work for the held job has been performed: an attach, attribution, or proof can have started a guarded write before its wait. The mutation permit and scope join are unchanged. `committing`, `dropping`, `linking`, and `submitting` remain busy and outside the parent.

## Pinned beta contracts

Two-argument `createStateConfig(path, config)` carries Effect actions, named invokes, state input, and ancestor context across file boundaries. The concrete setup type is imported as a type by region factories. Cross-parent targets use explicit IDs declared in the typed setup contract; the old IDs are retained when nesting changes the path. The beta's inline Effect setup state type does not declare `id`, but a structurally typed contract with schema fields preserves it through the Effect adapter. A cast or runtime-only string is not needed.

`standardSchemaValidator()` checks active inputs and context before running their effects; an unvalidated schema supplies types only. The validation tripwire uses isolated contracts rather than imposing new runtime validation on unrelated production routes. Compose routing replacements in one `provide` call: a second `provide` may inherit narrowed return types from the first replacement. Routing assertions are not proof of writes or replies; those use the real effects on recording stores. The effect-hosted transition does not supply live inspection microsteps. For `MOVED → DELETED`, inspect pure microsteps against the held snapshot and separately check the live destination and correlated superseded reply.

## Verification before integration

- On `sem-base`, the exact command refusal, the 16-leaf priority matrix, the transient route with a live reply, and the controlled render/write order all passed. The matching defects were detected: no loading preemption, preemption during a commit, reply to the wrong request, and deletion without the permit.
- Verifying commit `ad22f02d3b8e0c4689d5facfeb6f15051b9408e5` contains the temporary runner and the model it checked. The runner is removed in the next commit. To replay in a repository that contains the pinned `sem-base` object `e6e803f37e77c69426cb72983c4c773f323b34c8`:

  ```sh
  git worktree add --detach ../directorate-ship-replay ad22f02d3b8e0c4689d5facfeb6f15051b9408e5
  cd ../directorate-ship-replay
  bun install --frozen-lockfile
  SEM_LANE=1 node tools/refactor/ship-pilot-equivalence.mjs
  ```

  The runner compared 10,000 fixed-seed (`0x51a7cafe`) five-event scripts, plus direct deletion and command-load completions. It compares settled state, context, state inputs, tags, status, output, errors, child IDs, and ordered executable descriptors with invocation inputs, action args, and timer events. The state-value projection removes only the deliberate extra parent; it preserves refusal fields and compares stable actor IDs rather than live references. These are pure routing checks with seeded active leaves, not host or storage coverage.

- The candidate's routing, state validation, handover, and mutation checks do not substitute for §4.0 admission of the shared preservation suites, including the differential oracle.

### Admission follow-up

- **P2:** The nested context validator accepts a `ShipState` decoded from storage. The same decoded fields without the class identity fail at `state.context` before the registered action or invoke runs.
- **P3:** The pure matrix observes exactly one `supersede` action for the held request in each of the 12 preemptible leaves and none in the four protected leaves. The live `MOVED → DELETED` witness counts executions rather than Deferred completions. Separate live runs in `attaching`, `attributing`, and `proving` hold the actual storage write, observe the superseded caller's reply while deletion is pending, and record the write landing before either removal.
- **P6:** The success witness still releases a replaced load into inquiry. The failure witness releases a replaced load under `TestClock`, checks the transient `aborting` route and the live command's correlated defect reply, and records zero rejections from the local actor system.

All nine focused witnesses also passed against pinned `sem-base` in a scratch copy, with test-only import and state-path adapters. In separate one-sided runs on both revisions, the tests failed as expected when the class validator was removed, the supersede action was duplicated or miscorrelated, a protected commit was preempted, deletion bypassed the write permit, or the load error skipped aborting.
