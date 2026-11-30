# Property matrix

Rows live with their source audit. Each names preconditions, allowed outcomes, baseline code, and either an existing guarding control or a proposed mutant. A proposed property is **not admitted** until the same check has been run against the untouched baseline and its rule-breaking mutant. The prior suite's mutation score is not that evidence.

| Ownership unit | Draft rows | Evidence |
| --- | --- | --- |
| W1-a · Mailroom | W1a-P01–P09: FIFO, cancellation, admission, deadline, claim, teardown, posted work, process lock, and hook budget | [Mailroom property rows](audit/W1-a.md#baseline-property-rows) |
| W1-b · Station and Claims | ST-P1–P8, CL-P1–P3, CL/ST-P4: lifecycle, backpressure, tap precedence, replay, ownership, hints, and reload overlap | [Station property rows](audit/W1-b.md#property-matrix-draft) |
| W1-c · Host edge | P01–P12: child lifecycle, Git failure policy, working tree, tool and hook admission, session activity, location, PID liveness, codecs, and IDs | [Host property rows](audit/W1-c.md#property-matrix-current-witnesses-and-mutation-identification) |
| W1-d · Records | Lease placement, retention, release/reload, journal failure injection, export selection, ZIP contents and final publication | [L1–L4, J1–J3, R1, X1–X2, S1](audit/W1-d.md#properties) |
| W1-e · Seal | Writer admission and cancellation, snapshot capture, freshness, raw diff transport, reads and receipts, canonical wire | [P1–P9](audit/W1-e.md#properties) |
| W1-f · Dispatch and agents | Launch and return, ask vs post, two scopes of origin tracking, wait, role and phase admission, bundled assets | [D1–D10 and A1–A4](audit/W1-f.md#properties) |
| W1-g · Settings, ledger, report | Configuration conflict and normalization, duplicate chains, gate order, publish, stable notice identity on replay | [Slice properties](audit/W1-g.md#properties) |
| W2-a · Review machine | Request admission and reply, restoring, clock/maintenance priority, settings freeze, origins, custody, refresh/recheck and stamps | [Review machine properties](audit/W2-a.md#properties) |
| W2-b · Review Bureau | Writer ownership, inline and posted operations, observer move/end, phase bulletins, boot, wake-intent replay and prefix | [P1–P13](audit/W2-b.md#properties) |
| W2-c · Binding | Reserve before mutation, recovered intent, Location selection, caller and latch lifetime, conditional marker clear, linking | [P01–P11](audit/W2-c.md#properties) |
| W2-d · Ship machine | Admission vs answer, deletion vs commit, yield, render, exact write order, proof and restore | [S1–S7](audit/W2-d.md#properties) |
| W2-e · Ship effects | Join before releasing claim, intent before host send, stamp before chain, proof before progress, wire and time edges | [W1–W6](audit/W2-e.md#properties) |
| W3-a / W3-b | Ordered registration including callbacks of the same name; installed subpaths; mutation guards and runner isolation | [Composition](audit/W3-a.md#properties) · [Harness](audit/W3-b.md#properties) |
