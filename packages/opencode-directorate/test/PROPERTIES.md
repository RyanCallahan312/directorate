# Property matrix

The package suite runs the stored-contract, routing, protocol, policy, concurrency, and reload checks described below. The historical matrix records preconditions, allowed outcomes, baseline code, and either an existing guarding control or a proposed mutant. A proposed property is **not admitted** until the same check has been run against the untouched baseline and its rule-breaking mutant. The prior suite's mutation score is not that evidence.

### Recording an admission

Record the following with each suite so another reviewer can reproduce its result:

| Row | Positive run | Negative run |
| --- | --- | --- |
| Property ID, checked file and test title | Exact command, tested revision, seed or fixed schedule, and number of completed cases | The same check and inputs, the control ID or exact single-site edit, and the assertion or observable that failed |

For a preservation check, use the new **test driver** with the production revision that establishes the contract on the positive run (`sem-base` for the historical admissions below). On the negative run, change only the specified baseline behavior. A timeout, type/load error, mutation that did not apply exactly once, or exhausted generator does not demonstrate sensitivity. A shrink is reproducible evidence when the original seed and replay token are retained. If a probe contradicts the property, record the baseline's behavior in [observable.md](../../../docs/adr/observable.md) and revisit the property. The [scratch probes](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/audit/preservation-probes.md) are leads, not admissions.

For a structural check, use a valid and an invalid candidate fixture. If the check uses resolved types, first establish that the fixture compiles; for a compile-time control, record the expected diagnostic code and location and the compiling positive twin. The [oracle sensitivity report](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/oracle-sensitivity.md) lists the controls the comparator could not catch alongside their actual guarding tests.

### Preservation evidence

| Question | Baseline and matched negative runs |
| --- | --- |
| Can the old and new releases read what the other writes, including interrupted journals and exports? | [Schema generators](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/admissions/arbitraries.md) · [Both storage directions, recovery and ZIPs](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/admissions/wire.md) |
| Is an event handled, and what does its caller actually observe? | [Reachable and transient state witnesses](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/admissions/routing.md) · [Real commits, adoption, and replies](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/admissions/protocol.md) |
| Which decisions can change an aggregate? | [Pure policy and transitions](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/admissions/policy.md) |
| What survives interruption, concurrent work, or reload? | [Single-version schedules](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/admissions/schedules.md) · [Both live activation orders](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/admissions/overlap.md) · [Competing commands on mismatched stored keys](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/admissions/reconcile-key.md) |

The [whole-plugin oracle evidence](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/admissions/oracle-runner.md) is separate. A successful fixed replay or a partial deep run does not admit the oracle.

The [foundation exit record](https://github.com/RyanCallahan312/directorate/blob/da1eacf69be7f70badfbeb05e6c3621982aa50f2/refactor/admissions/foundation-exit.md) pins the Wave 1 starting tree and its completed preservation gates.

### Baseline rows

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
