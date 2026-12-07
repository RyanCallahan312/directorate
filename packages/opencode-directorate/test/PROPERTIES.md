# Property matrix

Which decision should change when a test fails? Read the expectation in its suite's context:

| Promise | Suites and consumer | Evidence that matters |
| --- | --- | --- |
| `product` | Plugin, pure, service, lifecycle, Git, records, in-memory runtime, machine routing/protocol, and Dispatch settlement. A caller, concurrent writer or recovering reader relies on the result. | Replies, evidence ownership, durable records, deadline and cleanup outcomes. |
| `compatibility` | Stored contracts and wire, restart upgrade, surface, package entries, and the OpenCode host conformance witness. | The pinned release reads or resumes real data; the doubles match the published runtime trace for the probed registration, invocation, hook, storage, instruction, and inbox behaviors. Same-hook order matters when the second callback sees the first one's effects. |
| `harness` | Test selection, host harness, and worker and native compiler lifecycle. CI also runs mutation controls and tooling tests as harness checks. | A missed test, surviving fault, or unreaped child fails the check that owns it. |
| `policy` | Arbitrary coverage, machine inventory, event matrix, semantic policy, and XState/Effect runtime assumptions. Lint, typechecking, and Effect skill checks are separate engineering policy gates in CI. | A missing registration, unhandled event or discarded Effect fails its check. Moving a definition without changing the policy should pass. |

`bun run test` and the test step in `bun run check` use the fast package suite. The complete package suite runs in `bun run ci` or with `bun run --cwd packages/opencode-directorate test:all` from the root (`bun test/run.ts --all` here).

Use `bun test/run.ts --suite <name>` from this package to run a complete group. `--suite policy` includes the compiler architecture, arbitrary coverage, and machine inventory checks; `--suite compatibility` includes the cross-release wire and restart-upgrade checks. Those checks are omitted in the fast loop. Mixed files can still contain cases with different purposes: a machine's **reply** is product behavior; discovery of that machine is policy.

A mutation control demonstrates sensitivity to its named defect. Use `bun run controls --tier contract` for durable product and compatibility promises or `bun run controls --tier regression` for narrower defects and internal checks. Strict CI runs both.

Default new and updated runtime contract controls to a stable `caseId` and `assertionId`. Prefix the witness title with `[case:<id>] ` and the expected assertion message with `[assert:<id>] `, keeping the human wording after each marker. Register each case ID once per test file. Multiple controls can share a case and name different assertions. A rename or reflow should preserve the pin; an ambiguous registration, wrong assertion, or stuck teardown fails the harness.

### Changing a supported release

Before changing a pin or expected output, state the affected input and the independently expected results:

| Direction | Acceptance case for the bump to Directorate `v0.2.2` / OpenCode `2.4.4` |
| --- | --- |
| Upgrade | The candidate opens an interrupted write from the released writer, recovers a consistent seal/ledger pair, and sees the same pair on reopening. |
| Downgrade | The released reader opens candidate data and recovers an interrupted candidate write using its own frozen install. |
| Export | The fixtures compare exported ZIP entries and manifest JSON values across revisions. |
| Restart upgrade (replaces mixed-version hot overlap) | A fresh candidate process reads and exports a review filed by the released process. Within one module version, the Station product tests cover both same-Location tap retirement orders. |

Exercise each supported case before switching [`release-pin.ts`](release-pin.ts) and its layout adapter. Upgrade, downgrade, export, and hot overlap have independent decisions. Keep historical wire inputs intact; add new examples for new formats. To drop one direction, replace `true` with a titled test (`title` and `verify`) for the supported migration, backup/restore, or restart path. CI runs that test in the same compatibility suite. Adding a tool changes the reviewable surface, not the old release's wire inputs.

### Recording an admission

Record the following with each suite so another reviewer can reproduce its result:

| Row | Positive run | Negative run |
| --- | --- | --- |
| Property ID, checked file and case ID or test title | Exact command, tested revision, seed or fixed schedule, and number of completed cases | The same check and inputs, the control ID or exact single-site edit, and the assertion ID or observable that failed |

Name a safe change that should pass and the defect that should fail before replacing a disputed check. On the negative run change only the specified behavior. A timeout, type/load error, mutation that did not apply exactly once, or exhausted generator does not demonstrate sensitivity. Keep the original seed and replay token for a shrunk failure.

For a structural check, use a valid and an invalid candidate fixture. If the check uses resolved types, first establish that the fixture compiles; for a compile-time control, record the expected diagnostic code and location and the compiling positive twin. The [oracle sensitivity report](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/oracle-sensitivity.md) lists the controls the comparator could not catch alongside their actual guarding tests.

### Handing off verification

Use the stage results in the release receipt for artifact-bound claims. For other verification, give one row per claim or omitted stage:

```text
claim | tree/ref | command (+ host/version) | completed/omitted/failed + reason
```

Give the exact tested commit or tree (including any uncommitted inputs), exact command and selection flags, and the host/runtime versions that matter. Mark omitted checks explicitly and say why they were omitted; for failures, give the failing stage and reason. A completed check establishes its claim only on the recorded tree. Rerun it after integration to make the claim for the integrated revision.

### Preservation evidence

| Question | Baseline and matched negative runs |
| --- | --- |
| Can the old and new releases read what the other writes, including interrupted journals and exports? | [Schema generators](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/admissions/arbitraries.md) · [Both storage directions, recovery and ZIPs](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/admissions/wire.md) |
| Is an event handled, and what does its caller actually observe? | [Reachable and transient state witnesses](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/admissions/routing.md) · [Real commits, adoption, and replies](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/admissions/protocol.md) |
| Which decisions can change an aggregate? | [Pure policy and transitions](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/admissions/policy.md) |
| What survives interruption, concurrent work, or reload? | [Single-version schedules](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/admissions/schedules.md) · [Both live activation orders](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/admissions/overlap.md) · [Competing commands on mismatched stored keys](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/admissions/reconcile-key.md) |

The [historical acceptance record](https://github.com/RyanCallahan312/directorate/blob/43bbc438/docs/adr/acceptance.md) records the 2,000-script comparison for `e37bb4f2`. That result applies to that revision only.

The [foundation exit record](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/admissions/foundation-exit.md) pins the Wave 1 starting tree and its completed preservation gates.

### Historical baseline rows

These rows describe the linked foundation revision, including retired capabilities such as Ship. Use the current suite table above for live coverage.

| Ownership unit | Draft rows | Evidence |
| --- | --- | --- |
| W1-a · Mailroom | W1a-P01–P09: FIFO, cancellation, admission, deadline, claim, teardown, posted work, process lock, and hook budget | [Mailroom property rows](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/audit/W1-a.md#baseline-property-rows) |
| W1-b · Station and Claims | ST-P1–P8, CL-P1–P3, CL/ST-P4: lifecycle, backpressure, tap precedence, replay, ownership, hints, and reload overlap | [Station property rows](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/audit/W1-b.md#property-matrix-draft) |
| W1-c · Host edge | P01–P12: child lifecycle, Git failure policy, working tree, tool and hook admission, session activity, location, PID liveness, codecs, and IDs | [Host property rows](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/audit/W1-c.md#property-matrix-current-witnesses-and-mutation-identification) |
| W1-d · Records | Lease placement, retention, release/reload, journal failure injection, export selection, ZIP contents and final publication | [L1–L4, J1–J3, R1, X1–X2, S1](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/audit/W1-d.md#properties) |
| W1-e · Seal | Writer admission and cancellation, snapshot capture, freshness, raw diff transport, reads and receipts, canonical wire | [P1–P9](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/audit/W1-e.md#properties) |
| W1-f · Dispatch and agents | Launch and return, ask vs post, two scopes of origin tracking, wait, role and phase admission, bundled assets | [D1–D10 and A1–A4](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/audit/W1-f.md#properties) |
| W1-g · Settings, ledger, report | Configuration conflict and normalization, duplicate chains, gate order, publish, stable notice identity on replay | [Slice properties](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/audit/W1-g.md#properties) |
| W2-a · Review machine | Request admission and reply, restoring, clock/maintenance priority, settings freeze, origins, custody, refresh/recheck and stamps | [Review machine properties](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/audit/W2-a.md#properties) |
| W2-b · Review Bureau | Writer ownership, inline and posted operations, observer move/end, phase bulletins, boot, wake-intent replay and prefix | [P1–P13](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/audit/W2-b.md#properties) |
| W2-c · Binding | Reserve before mutation, recovered intent, Location selection, caller and latch lifetime, conditional marker clear, linking | [P01–P11](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/audit/W2-c.md#properties) |
| W2-d · Ship machine | Admission vs answer, deletion vs commit, yield, render, exact write order, proof and restore | [S1–S7](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/audit/W2-d.md#properties) |
| W2-e · Ship effects | Join before releasing claim, intent before host send, stamp before chain, proof before progress, wire and time edges | [W1–W6](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/audit/W2-e.md#properties) |
| W3-a / W3-b | Ordered registration including callbacks of the same name; installed subpaths; mutation guards and runner isolation | [Composition](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/audit/W3-a.md#properties) · [Harness](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/audit/W3-b.md#properties) |
