import { test } from "bun:test";
// A review through the plugin: ownership, the full and panel flows, gates, notes, and directorate_wait.
import assert from "node:assert/strict";
import path from "node:path";

import { DateTime, Effect, Schema } from "effect";

import { LedgerJson } from "../../src/ledger/entry.ts";
import { runScoped } from "../effect-test.ts";
import { fixtureGit } from "../git-fixture.ts";
import {
  harness,
  present,
  repo,
  runEach,
  sealOf,
  settled,
  state,
  testWorld,
} from "../harness.ts";
import type { ToolBeforeEvent } from "../harness.ts";
import { runPromise, testSignal } from "../logs.ts";
import {
  add,
  following,
  onVirtualTime,
  readSealJson,
} from "../plugin-support.ts";

test("risk-budget gate: directorate_ledger_add drops below-bar claims, merges same-root candidates across workers, and records advisory ones without Compliance", async () => {
  const { call } = await harness(repo());

  const sealed = await call("directorate_seal", {
    mode: "standard",
    target: { kind: "local" },
  });

  const seal = sealOf(sealed.content);

  const ledgerAt = async () => {
    const text = await Bun.file(path.join(state, seal, "ledger.json")).text();

    return Schema.decodeSync(LedgerJson)(text);
  };

  const card = {
    blast_radius: "module",
    impact: "broken-today",
    root_cause: "Unchecked divisor",
    trigger_realism: "proven-caller",
  };

  await assert.rejects(
    call(
      "directorate_ledger_add",
      add(seal, { ...card, trigger_realism: "hypothetical" }),
      "directorate_auditor",
      "scout"
    ),
    /hypothetical trigger: below the standard risk bar\. Not recorded/u
  );
  await assert.rejects(
    call(
      "directorate_ledger_add",
      add(seal, { impact: "broken-today" }),
      "directorate_auditor",
      "scout"
    ),
    /needs impact, trigger_realism, and blast_radius together/u
  );
  const untouched = await ledgerAt();
  assert.deepEqual(untouched.entries, []);

  const first = await call(
    "directorate_ledger_add",
    add(seal, card),
    "directorate_auditor",
    "scout"
  );

  assert.match(first.content, /^Recorded F1 \(open\)\./mu);

  const twin = await call(
    "directorate_ledger_add",
    add(seal, { ...card, root_cause: "unchecked  DIVISOR" }),
    "directorate_auditor",
    "second-scout"
  );

  assert.match(twin.content, /Recorded F2 as a duplicate of F1/u);

  const advised = await call(
    "directorate_ledger_add",
    add(seal, {
      ...card,
      impact: "regression-risk",
      root_cause: "Fragile divisor check",
      trigger_realism: "boundary-input",
    }),
    "directorate_auditor",
    "scout"
  );

  assert.match(
    advised.content,
    /Recorded F3 \(open, advisory: regression risk without a proven caller\)/u
  );

  const { entries } = await ledgerAt();

  assert.deepEqual(
    entries.map((e) => [
      e.id,
      e.status,
      e.latestDuplicateTarget,
      e.isGateAdvised,
    ]),
    [
      ["F1", "open", undefined, false],
      ["F2", "duplicate", "F1", false],
      ["F3", "open", undefined, true],
    ]
  );
});

test("ownership: only the sealing session may cover or report", async () => {
  const { call } = await harness(repo());

  const contentResult2 = await call("directorate_seal", {
    mode: "standard",
    target: { kind: "local" },
  });

  const seal = sealOf(contentResult2.content);

  await assert.rejects(
    call("directorate_report", { seal }, "directorate_liaison", "other-lead"),
    /Only the session that sealed/u
  );
  await assert.rejects(
    call(
      "directorate_coverage",
      { disposition: "skipped", note: "x", regions: ["R1"], seal },
      "directorate_liaison",
      "other-lead"
    ),
    /Only the session that sealed/u
  );
  await call(
    "directorate_ledger_add",
    add(seal),
    "directorate_auditor",
    "scout"
  );
  await assert.rejects(
    call(
      "directorate_ledger_verdict",
      {
        evidence: ["src/a.ts:1"],
        id: "F1",
        rationale: "r",
        seal,
        verdict: "refuted",
      },
      "build",
      "build"
    ),
    /Only directorate_liaison or directorate_compliance/u
  );
  await assert.rejects(
    call("directorate_ledger_verdict", {
      evidence: ["src/a.ts:1"],
      id: "F1",
      rationale: "r",
      seal,
      verdict: "refuted",
    }),
    /needs directorate_compliance/u
  );

  // A well-formed id with no entry and a malformed one read the same.
  const noEntry = (id: string) =>
    assert.rejects(
      call("directorate_ledger_verdict", {
        evidence: ["src/a.ts:1"],
        id,
        rationale: "r",
        seal,
        verdict: "refuted",
      }),
      { message: `No entry ${id}.` }
    );

  await noEntry("F9");
  await noEntry("E1");

  const noDuplicateTarget = (evidence: string) =>
    assert.rejects(
      call(
        "directorate_ledger_verdict",
        {
          evidence: [evidence],
          id: "F1",
          of: "lead",
          rationale: "r",
          seal,
          verdict: "duplicate",
        },
        "directorate_compliance",
        "checker"
      ),
      { message: `duplicate needs "of": an existing entry id.` }
    );

  await noDuplicateTarget("src/a.ts:1");
  // A missing duplicate target is refused even when evidence validation would also fail.
  await noDuplicateTarget("not an evidence reference");
});

test("deciding a duplicate root through the verdict tool persists reopened descendants", async () => {
  const { call } = await harness(repo());

  const { content } = await call("directorate_seal", {
    mode: "standard",
    target: { kind: "local" },
  });

  const seal = sealOf(content);

  const file = (title: string) =>
    call(
      "directorate_ledger_add",
      add(seal, { title }),
      "directorate_auditor",
      "scout"
    );

  await file("Root");
  await file("Direct duplicate");
  await file("Transitive duplicate");

  const decide = (input: { id: string; verdict: string; of?: string }) =>
    call(
      "directorate_ledger_verdict",
      {
        evidence: ["src/a.ts:2"],
        rationale: "retraced",
        seal,
        ...input,
      },
      "directorate_compliance",
      "checker"
    );

  await decide({ id: "F1", verdict: "confirmed" });
  await decide({ id: "F3", of: "F2", verdict: "duplicate" });
  await decide({ id: "F2", of: "F1", verdict: "duplicate" });
  await decide({ id: "F1", verdict: "refuted" });

  const { entries } = Schema.decodeSync(LedgerJson)(
    await Bun.file(path.join(state, seal, "ledger.json")).text()
  );

  assert.deepEqual(
    entries.map(({ id, status }) => [id, status]),
    [
      ["F1", "refuted"],
      ["F2", "open"],
      ["F3", "open"],
    ]
  );
});

test("full flow: children registered at launch, gates, compliance confirms, report stops running children", async () => {
  const { S, call, launch, interrupted } = await harness(repo());

  const contentResult3 = await call("directorate_seal", {
    mode: "standard",
    target: { kind: "local" },
  });

  const seal = sealOf(contentResult3.content);

  const contentResult4 = await call("directorate_diff", { seal });
  const d1 = contentResult4.content;
  assert.match(d1, /columns: old line, new line/u);
  assert.match(d1, /^\s+2 \+export const div/mu);

  const finish = await launch(
    "call-1",
    "directorate_auditor",
    "lens: correctness\nseal: x\nquestion: Is y ever zero?",
    "child1",
    "running"
  );

  await settled(undefined, testSignal());

  const running = await runScoped(readSealJson(seal));
  const linked = present(running.children[0]);
  assert.deepEqual(
    [linked.status, linked.session],
    ["running", S("child1")],
    "linked when its session was created"
  );
  await assert.rejects(
    call("directorate_report", { seal }),
    /Still running: directorate_auditor/u
  );
  await finish();
  const finished = await runScoped(readSealJson(seal));
  assert.equal(present(finished.children[0]).session, S("child1"));
  await assert.rejects(
    call(
      "directorate_ledger_add",
      add(seal, { quote: "export const div = (x, y) => x % y" }),
      "directorate_auditor",
      "child1"
    ),
    /quote not found/u
  );
  await call(
    "directorate_ledger_add",
    add(seal),
    "directorate_auditor",
    "child1"
  );
  await call(
    "directorate_ledger_add",
    add(seal, {
      evidence: ["src/b.ts:1"],
      line: 1,
      path: "src/b.ts",
      quote: "export const b = 2",
      severity: "minor",
      title: "Speculative",
    }),
    "directorate_auditor",
    "child1"
  );
  await call(
    "directorate_ledger_verdict",
    {
      evidence: ["./src/a.ts:2"],
      id: "F1",
      rationale: "retraced",
      seal,
      verdict: "confirmed",
    },
    "directorate_compliance",
    "ref"
  );

  const contentResult5 = await call(
    "directorate_ledger_list",
    { ids: ["F1"], seal },
    "directorate_compliance",
    "ref"
  );

  assert.match(
    contentResult5.content,
    /confirmed \(important\) by directorate_compliance: retraced \[src\/a.ts:2\]/u
  );

  const contentResult6 = await call(
    "directorate_ledger_list",
    { brief: true, seal },
    "directorate_compliance",
    "ref"
  );

  assert.match(
    contentResult6.content,
    /- F2 \[open\] minor · Speculative — src\/b.ts:1/u
  );
  await assert.rejects(
    call("directorate_report", { seal }),
    /Protocol hold \(Unverified Dossier\): 1 entries/u
  );

  const contentResult7 = await call("directorate_report", {
    approach: "ok",
    seal,
  });

  const md = contentResult7.content;

  assert.match(md, /status: \*\*partial\*\*/u);
  assert.match(md, /\[Important\] Division by zero/u);
  assert.match(md, /### Unverified Leads[\s\S]*Speculative/u);
  assert.match(md, /directorate_auditor did not finish: Is y ever zero\?/u);
  assert.deepEqual(interrupted, [S("child1")]);
  await assert.rejects(
    call("directorate_ledger_add", add(seal), "directorate_auditor", "child1"),
    /already reported/u
  );
  const contentResult8 = await call("directorate_report", { seal });
  assert.equal(contentResult8.content, md);
});

test("[case:panel-reply-privacy] panel: seats assigned at launch, separate reads, credit across seats, a gate for missing seats, one combined report", async () => {
  const { S, call, hooks, bus } = await harness(repo());
  const models = ["prov/alpha#high", "prov/beta", "other/gamma#xhigh"];
  await assert.rejects(
    call("directorate_seal", {
      mode: "standard",
      panel_models: ["no-provider"],
      target: { kind: "local" },
    }),
    /providerID\/modelID/u
  );

  const contentResult9 = await call("directorate_seal", {
    mode: "standard",
    panel_models: models,
    target: { kind: "local" },
  });

  const out = contentResult9.content;

  assert.match(
    out,
    /budget 30 min/u,
    "a panel gets half again the mode's budget"
  );
  assert.match(out, /Directorate Seats \(3\): alpha#high, beta, gamma#xhigh/u);
  const seal = sealOf(out);

  // Launched without a model, each Seat takes the next open seat; its title names the seat, and its session claims it.
  const launch = async (callId: string, child: string) => {
    const event: ToolBeforeEvent = {
      agent: "directorate_liaison",
      id: callId,
      input: {
        agent: "directorate_seat",
        description: "Directorate Seat",
        prompt: `seal: ${seal}`,
      },
      sessionID: S("lead"),
      tool: "subagent",
    };

    await present(hooks["tool.execute.before"])(event);
    testWorld().parents.set(S(child), S("lead"));
    await bus.emit({
      data: {
        agent: "directorate_seat",
        parentID: S("lead"),
        sessionID: S(child),
        title: event.input?.description,
      },
      type: "session.created",
    });
    await settled(undefined, testSignal());

    return present(event.input);
  };

  const inputs = [
    await launch("p1", "pa"),
    await launch("p2", "pb"),
    await launch("p3", "pc"),
  ];

  assert.deepEqual(
    inputs.map((i) => [i.model, i.description]),
    models.map((m, i) => [
      m,
      `Directorate Seat · ${m.slice(m.indexOf("/") + 1)} · p${i + 1}`,
    ])
  );
  const stored = await runScoped(readSealJson(seal));
  assert.deepEqual(
    stored.children.map((c) => [c.model, c.session]),
    models.map((m, i) => [m, S(`p${String.fromCodePoint(97 + i)}`)])
  );

  // Every seat reads every region, apart from the Liaison and from each other.
  await runEach(["pa", "pb"], async (p) => {
    const contentResult10 = await call(
      "directorate_diff",
      { seal },
      "directorate_seat",
      p
    );

    assert.match(contentResult10.content, /export const div/u);

    const contentResult11 = await call(
      "directorate_diff",
      { seal },
      "directorate_seat",
      p
    );

    assert.match(contentResult11.content, /All regions have been read/u);
  });

  const contentResult12 = await call("directorate_diff", { seal });
  assert.match(
    contentResult12.content,
    /export const div/u,
    "Seat reads do not cover the Liaison"
  );

  const alphaTitle = "Division by zero (alpha-candidate-8fd2)";
  const alphaBrief = "alpha-brief-c41e";
  const betaTitle = "Divide by zero (beta-candidate-7ac9)";
  const betaBrief = "beta-brief-5de3";
  const findingText = /(?:alpha|beta)-(?:candidate|brief)-/u;

  const alphaAdd = await call(
    "directorate_ledger_add",
    add(seal, {
      brief: `none: searched guard in src/ (${alphaBrief})`,
      title: alphaTitle,
    }),
    "directorate_seat",
    "pa"
  );

  assert.match(alphaAdd.content, /Recorded F1 \(open\)/u);

  const betaAdd = await call(
    "directorate_ledger_add",
    add(seal, {
      brief: `none: traced callers (${betaBrief})`,
      title: betaTitle,
    }),
    "directorate_seat",
    "pb"
  );

  assert.match(betaAdd.content, /Recorded F2 \(open\)/u);
  assert.doesNotMatch(
    betaAdd.content,
    /alpha-(?:candidate|brief)-/u,
    "[assert:seat-filing-hides-peer] the filing receipt omits the nearby peer's title and brief"
  );

  await runEach(["pa", "pb"], async (seat) => {
    const note = await call(
      "directorate_note",
      { kind: "assumption", seal, text: "Scope is src." },
      "directorate_seat",
      seat
    );

    assert.match(note.content, /Noted \(assumption\)/u);
    assert.doesNotMatch(
      note.content,
      findingText,
      "[assert:seat-note-hides-findings] the note receipt omits dossier text"
    );
  });

  const assigned = await call(
    "directorate_ledger_list",
    { ids: ["F1"], seal },
    "directorate_compliance",
    "ref"
  );

  assert.ok(assigned.content.includes(alphaTitle));
  assert.ok(assigned.content.includes(alphaBrief));
  assert.doesNotMatch(
    assigned.content,
    /beta-(?:candidate|brief)-/u,
    "[assert:compliance-details-hide-unselected] full details omit unrequested peer entries"
  );

  const overview = await call(
    "directorate_ledger_list",
    { brief: true, seal },
    "directorate_compliance",
    "ref"
  );

  assert.ok(
    overview.content.includes(alphaTitle) &&
      overview.content.includes(betaTitle)
  );
  assert.match(overview.content, /^- F1 .* by alpha#high\b/mu);
  assert.match(overview.content, /^- F2 .* by beta\b/mu);
  assert.doesNotMatch(
    overview.content,
    /(?:alpha|beta)-brief-/u,
    "[assert:compliance-overview-hides-briefs] the duplicate-finding overview omits full evidence briefs"
  );

  const confirmed = await call(
    "directorate_ledger_verdict",
    {
      evidence: ["src/a.ts:2"],
      id: "F1",
      rationale: "retraced",
      seal,
      verdict: "confirmed",
    },
    "directorate_compliance",
    "ref"
  );

  assert.match(confirmed.content, /F1 → confirmed/u);
  assert.doesNotMatch(
    confirmed.content,
    findingText,
    "[assert:compliance-verdict-hides-findings] the verdict receipt omits dossier text"
  );

  const duplicate = await call(
    "directorate_ledger_verdict",
    {
      evidence: ["src/a.ts:2"],
      id: "F2",
      of: "F1",
      rationale: "same",
      seal,
      verdict: "duplicate",
    },
    "directorate_compliance",
    "ref"
  );

  assert.match(duplicate.content, /F2 → duplicate/u);
  assert.doesNotMatch(duplicate.content, findingText);

  await runEach(["pa", "pb"], (p) =>
    bus.emit({ data: { sessionID: S(p) }, type: "session.idle" })
  );

  await bus.emit({
    data: { error: { message: "execution failed" }, sessionID: S("pc") },
    type: "session.execution.failed",
  });
  await settled(undefined, testSignal());
  await assert.rejects(
    call("directorate_report", { seal }),
    /Protocol hold \(Seats\): 1 of 3 Directorate Seats returned no review: gamma#xhigh \(failed\)/u
  );
  // A relaunch takes the failed seat again; when that run fails too, the report goes out without it.
  const modelResult = await launch("p4", "pd");
  assert.equal(modelResult.model, "other/gamma#xhigh");
  await present(hooks["tool.execute.after"])({
    id: "p4",
    result: { metadata: { sessionID: S("pd"), status: "failed" } },
    sessionID: S("lead"),
    status: "completed",
    tool: "subagent",
  });
  await settled(undefined, testSignal());
  await assert.rejects(
    call("directorate_report", { seal }),
    /Protocol hold \(Seats\)/u,
    "a new failed run is a new gap"
  );
  const contentResult16 = await call("directorate_report", { seal });
  const md = contentResult16.content;
  assert.match(md, /status: \*\*partial\*\*/u);
  assert.match(md, /1 of 3 Directorate Seats did not review/u);
  assert.match(
    md,
    /Directorate Seats: alpha#high, beta, gamma#xhigh \(memetic isolation intact\)/u
  );
  assert.match(
    md,
    /\[Important\] Division by zero \(alpha-candidate-8fd2\)\*\* — `src\/a.ts:2` · defect · correctness · seats 2\/3/u
  );
  assert.match(
    md,
    /raised by alpha#high, confirmed by directorate_compliance · also raised by beta/u
  );
  assert.match(
    md,
    /### Directorate Seats\n\| Seat \| Review \| Raised \| Confirmed \| Only this seat \|\n.*\n\| alpha#high \| completed \| 1 \| 1 \| — \|\n\| beta \| completed \| 1 \| 1 \| — \|\n\| gamma#xhigh \| failed \| 0 \| 0 \| — \|/u
  );
  assert.match(md, /Directorate Seat gamma#xhigh: its review failed/u);
  assert.doesNotMatch(
    md,
    /directorate_seat did not complete/u,
    "a failed seat is reported once, as its seat"
  );
});

test("panel: true seats the default models; a seat named a model by the Liaison keeps it", async () => {
  const { S, call, hooks } = await harness(repo());

  const contentResult17 = await call("directorate_seal", {
    mode: "standard",
    panel: true,
    target: { kind: "local" },
  });

  const seal = sealOf(contentResult17.content);

  const stored = await runScoped(readSealJson(seal));
  assert.equal(stored.panel?.length, 5);

  const event: ToolBeforeEvent = {
    agent: "directorate_liaison",
    id: "p1",
    input: {
      agent: "directorate_seat",
      model: "prov/chosen",
      prompt: "x",
    },
    sessionID: S("lead"),
    tool: "subagent",
  };

  await present(hooks["tool.execute.before"])(event);
  assert.equal(event.input?.model, "prov/chosen");
  const dispatched = await runScoped(readSealJson(seal));
  assert.equal(present(dispatched.children[0]).model, "prov/chosen");

  const contentResult18 = await call("directorate_seal", {
    abandon: true,
    mode: "standard",
    target: { kind: "local" },
  });

  assert.match(
    contentResult18.content,
    /^(?![\s\S]*Directorate Seats \()/u,
    "no panel unless asked"
  );
});

test("gates fire again for new gaps: a new entry after an acknowledged open gate pushes back once more", async () => {
  const { call } = await harness(repo());

  const contentResult25 = await call("directorate_seal", {
    mode: "standard",
    target: { kind: "local" },
  });

  const seal = sealOf(contentResult25.content);

  await call("directorate_diff", { seal });
  await call(
    "directorate_ledger_add",
    add(seal, { severity: "minor" }),
    "directorate_auditor",
    "scout"
  );
  await assert.rejects(
    call("directorate_report", { seal }),
    /Protocol hold \(Unverified Dossier\): 1 entries/u
  );
  await call(
    "directorate_ledger_add",
    add(seal, {
      evidence: ["src/b.ts:1"],
      line: 1,
      path: "src/b.ts",
      quote: "export const b = 2",
      severity: "minor",
      title: "Another",
    }),
    "directorate_auditor",
    "scout"
  );
  await assert.rejects(
    call("directorate_report", { seal }),
    /Protocol hold \(Unverified Dossier\): 2 entries/u,
    "F2 is new"
  );
  const contentResult26 = await call("directorate_report", { seal });
  const md = contentResult26.content;
  assert.match(md, /2 leads unverified/u);
});

test("a completed report closes the ledger", async () => {
  const { call } = await harness(repo());

  const contentResult27 = await call("directorate_seal", {
    mode: "standard",
    target: { kind: "local" },
  });

  const seal = sealOf(contentResult27.content);

  await call("directorate_diff", { seal });
  await call("directorate_report", { seal });
  await assert.rejects(
    call("directorate_ledger_add", add(seal), "directorate_auditor", "scout"),
    /already reported/u
  );
});

test("child events: a late subagent result preserves completion and failure overrides idle", async () => {
  const { S, call, launch, bus } = await harness(repo());

  const contentResult28 = await call("directorate_seal", {
    mode: "standard",
    target: { kind: "local" },
  });

  const seal = sealOf(contentResult28.content);

  await call("directorate_diff", { seal });

  const fin1 = await launch(
    "c1",
    "directorate_auditor",
    "lens: correctness\nseal: x\nquestion: q1",
    "a",
    "running"
  );

  await bus.emit({ data: { sessionID: S("a") }, type: "session.idle" });
  await fin1();
  await settled(undefined, testSignal());
  const completed = await runScoped(readSealJson(seal));
  assert.equal(present(completed.children[0]).status, "completed");

  const fin2 = await launch(
    "c2",
    "directorate_auditor",
    "lens: correctness\nseal: x\nquestion: q2",
    "b",
    "running"
  );

  await fin2();
  await bus.emit({
    data: { error: { message: "execution failed" }, sessionID: S("b") },
    type: "session.execution.failed",
  });
  await bus.emit({ data: { sessionID: S("b") }, type: "session.idle" });
  await settled(undefined, testSignal());
  const failed = await runScoped(readSealJson(seal));
  assert.equal(present(failed.children[1]).status, "failed");
  const contentResult29 = await call("directorate_report", { seal });
  assert.match(
    contentResult29.content,
    /directorate_auditor did not complete: q2/u
  );
});

test("directorate_note answered: only the Liaison settles a failed Auditor's exact question", async () => {
  const { S, call, launch, bus } = await harness(repo());

  const contentResult = await call("directorate_seal", {
    mode: "standard",
    target: { kind: "local" },
  });

  const seal = sealOf(contentResult.content);

  await call("directorate_diff", { seal });

  const fin = await launch(
    "c1",
    "directorate_auditor",
    "lens: correctness\nseal: x\nquestion: q2",
    "b",
    "running"
  );

  await fin();
  await bus.emit({
    data: { error: { message: "execution failed" }, sessionID: S("b") },
    type: "session.execution.failed",
  });
  await bus.emit({ data: { sessionID: S("b") }, type: "session.idle" });

  await assert.rejects(
    call(
      "directorate_note",
      { kind: "answered", seal, text: "q2" },
      "directorate_auditor",
      "scout"
    ),
    /Only directorate_liaison/u
  );
  await assert.rejects(
    call("directorate_note", { kind: "answered", seal, text: "q3" }),
    /verbatim: "q2"/u
  );
  await call("directorate_note", {
    kind: "answered",
    seal,
    text: "question: q2",
  });

  const reported = await call("directorate_report", { seal });
  const md = reported.content;
  assert.match(md, /status: \*\*complete\*\*/u);
  assert.doesNotMatch(md, /did not complete|unanswered/iu);
});

test("directorate_note answered: a failed run that is not an Auditor's has no question to settle", async () => {
  const { S, call, launch, bus } = await harness(repo());

  const contentResult = await call("directorate_seal", {
    mode: "standard",
    target: { kind: "local" },
  });

  const seal = sealOf(contentResult.content);

  await call("directorate_diff", { seal });

  const fin = await launch(
    "c1",
    "directorate_compliance",
    "seal: x\nquestion: q4",
    "r",
    "running"
  );

  await fin();
  await bus.emit({
    data: { error: { message: "execution failed" }, sessionID: S("r") },
    type: "session.execution.failed",
  });
  await settled(undefined, testSignal());
  const failed = await runScoped(readSealJson(seal));
  assert.equal(present(failed.children[0]).status, "failed");

  await assert.rejects(
    call("directorate_note", { kind: "answered", seal, text: "q4" }),
    /No failed Auditor question is unanswered/u
  );
});

test("directorate_wait: the Liaison waits in its turn until a run finishes, and hears what it recorded", async () => {
  const { S, call, launch, bus } = await harness(repo());

  const contentResult30 = await call("directorate_seal", {
    mode: "standard",
    target: { kind: "local" },
  });

  const seal = sealOf(contentResult30.content);

  const contentResult31 = await call("directorate_wait", { seal });
  assert.match(
    contentResult31.content,
    /No Auditor, Seat, or Compliance runs are running/u
  );
  await launch(
    "c1",
    "directorate_auditor",
    "lens: correctness\nseal: x\nquestion: q1",
    "a",
    "running"
  );
  await launch(
    "c2",
    "directorate_compliance",
    "seal: x\nentries: [F1]",
    "b",
    "running"
  );
  await assert.rejects(
    call("directorate_wait", { seal }, "directorate_liaison", "other-lead"),
    /Only the session that sealed/u
  );
  let returned = false;
  const follow = following(testSignal());

  const waiting = call(
    "directorate_wait",
    { seal },
    undefined,
    undefined,
    follow.run
  ).then((result) => {
    returned = true;

    return result.content;
  });

  // The wait saw nothing finished and follows the review for what changes next.
  await Promise.race([
    follow.started,
    waiting.then((content) => assert.fail(content)),
  ]);
  assert.equal(returned, false, "nothing finished: still waiting");
  await call("directorate_ledger_add", add(seal), "directorate_auditor", "a");
  await bus.emit({ data: { sessionID: S("a") }, type: "session.idle" });
  const out = await waiting;
  assert.match(
    out,
    /^- directorate_auditor completed \(ses_a-[^)]+\): raised F1$/mu
  );
  assert.match(
    out,
    /Still running \(1\): directorate_compliance \(ses_b-[^)]+\)\. .*call directorate_wait again/u
  );
  await bus.emit({ data: { sessionID: S("b") }, type: "session.idle" });
  await settled(undefined, testSignal());
  const contentResult32 = await call("directorate_wait", { seal });
  assert.match(
    contentResult32.content,
    /directorate_compliance completed .*recorded nothing/u
  );
  const drained = await call("directorate_wait", { seal });
  assert.match(
    drained.content,
    /No Auditor, Seat, or Compliance runs are running/u
  );
});

test("a Seat that returns normally after reading only one region cannot make a complete panel review", async () => {
  const { S, call, launch, bus } = await harness(repo());
  const model = "prov/alpha";

  const contentResult33 = await call("directorate_seal", {
    panel_models: [model],
    target: { kind: "local" },
  });

  const seal = sealOf(contentResult33.content);

  await call("directorate_diff", { seal });

  const returned = await launch(
    "seat",
    "directorate_seat",
    "Read the target",
    "seat",
    "running"
  );

  await returned();
  await call(
    "directorate_diff",
    { regions: ["R1"], seal },
    "directorate_seat",
    "seat"
  );
  await bus.emit({
    data: { sessionID: S("seat") },
    type: "session.execution.succeeded",
  });
  await settled(undefined, testSignal());
  await assert.rejects(
    call("directorate_report", { seal }),
    /Protocol hold \(Seats\).*1 regions unread/u
  );
  const contentResult34 = await call("directorate_report", { seal });
  const md = contentResult34.content;
  assert.match(md, /status: \*\*partial\*\*/u);
  assert.match(md, /Directorate Seat alpha: 1 of 2 regions unread/u);
});

test("a panel with nothing to review misses no Seat", async () => {
  const dir = repo();
  fixtureGit(dir, ["commit", "-qam", "clean"]);
  const { call } = await harness(dir);

  const sealed = await call("directorate_seal", {
    panel_models: ["prov/alpha"],
    target: { kind: "local" },
  });

  const seal = sealOf(sealed.content);
  const { content } = await call("directorate_report", { seal });
  assert.match(content, /status: \*\*complete\*\*/u);
  assert.doesNotMatch(content, /Directorate Seat alpha/u);
});

test("follow-ups to a subagent are new runs of its session: earlier runs keep their outcome, and directorate_wait reports the new run once", async () => {
  const { S, call, launch, bus, hooks, followUp } = await harness(repo());

  const contentResult35 = await call("directorate_seal", {
    mode: "standard",
    target: { kind: "local" },
  });

  const seal = sealOf(contentResult35.content);

  await call(
    "directorate_ledger_add",
    add(seal),
    "directorate_auditor",
    "scout"
  );
  await call(
    "directorate_ledger_add",
    add(seal, {
      evidence: ["src/b.ts:1"],
      line: 1,
      path: "src/b.ts",
      quote: "export const b = 2",
      severity: "minor",
      title: "Second",
    }),
    "directorate_auditor",
    "scout"
  );

  const runs = async () => {
    const stored = await runScoped(readSealJson(seal));

    return stored.children.map((k) => [k.call, k.session, k.status]);
  };

  await launch(
    "c1",
    "directorate_compliance",
    "seal: x\nentries: [F1]",
    "b",
    "running"
  );
  await call(
    "directorate_ledger_verdict",
    {
      evidence: ["src/a.ts:2"],
      id: "F1",
      rationale: "retraced",
      seal,
      verdict: "confirmed",
    },
    "directorate_compliance",
    "b"
  );
  await bus.emit({ data: { sessionID: S("b") }, type: "session.idle" });
  await settled(undefined, testSignal());

  const f2 = await followUp(
    "c2",
    "directorate_compliance",
    "b",
    "seal: x\nentries: [F2]"
  );

  assert.deepEqual(await runs(), [
    ["c1", S("b"), "completed"],
    ["c2", S("b"), "launching"],
  ]);
  await f2.enqueue();
  await f2.deliver();
  await settled(undefined, testSignal());
  // The child working again belongs to the follow-up, not the earlier run.
  await present(hooks["tool.execute.before"])({
    agent: "directorate_compliance",
    id: "r1",
    input: {},
    sessionID: S("b"),
    tool: "directorate_read",
  });
  const [firstRun] = await runs();
  assert.equal(firstRun?.[2], "completed");

  const follow = following(testSignal());

  const waiting = call(
    "directorate_wait",
    { seal },
    undefined,
    undefined,
    follow.run
  );

  // Let wait capture the running follow-up before sending its completion.
  await Promise.race([
    follow.started,
    waiting.then(({ content }) => assert.fail(content)),
  ]);
  await call(
    "directorate_ledger_verdict",
    {
      evidence: ["src/b.ts:1"],
      id: "F2",
      rationale: "guarded",
      seal,
      verdict: "refuted",
    },
    "directorate_compliance",
    "b"
  );
  await bus.emit({
    data: { sessionID: S("b") },
    type: "session.execution.succeeded",
  });
  const contentResult36 = await waiting;
  const out = contentResult36.content;
  assert.equal(out.match(/^- /gmu)?.length, 1, out);
  assert.match(
    out,
    /^- directorate_compliance completed \(ses_b-[^)]+\): decided F2 refuted$/mu,
    "only what this run recorded"
  );

  // A failed follow-up fails only itself.
  const f3 = await followUp(
    "c3",
    "directorate_compliance",
    "b",
    "seal: x\nentries: [F2]"
  );

  await f3.enqueue();
  await f3.deliver();
  await bus.emit({
    data: { error: { message: "execution failed" }, sessionID: S("b") },
    type: "session.execution.failed",
  });
  await settled(undefined, testSignal());
  const settledRuns = await runs();
  assert.deepEqual(
    settledRuns.map((r) => r[2]),
    ["completed", "completed", "failed"]
  );
  // Both calls can settle in the same busy period if it drains both prompts.
  await launch(
    "c4",
    "directorate_auditor",
    "lens: correctness\nseal: x\nquestion: q",
    "a",
    "running"
  );
  await settled(undefined, testSignal());
  const f5 = await followUp("c5", "directorate_auditor", "a", "also check q2");
  await f5.enqueue();
  await f5.deliver();
  await bus.emit({
    data: { sessionID: S("a") },
    type: "session.execution.succeeded",
  });
  await settled(undefined, testSignal());
  const reusedRuns = await runs();
  assert.deepEqual(reusedRuns.slice(-2), [
    ["c4", S("a"), "completed"],
    ["c5", S("a"), "completed"],
  ]);
});

test("a queued terminal event from a background run cannot finish an undelivered follow-up, even in the same millisecond", async () => {
  const { S, call, launch, bus, followUp } = await harness(repo());

  const contentResult37 = await call("directorate_seal", {
    target: { kind: "local" },
  });

  const seal = sealOf(contentResult37.content);

  const agent = "directorate_auditor";
  const sessionID = S("a");

  const first = await launch(
    "first",
    agent,
    "lens: correctness\nquestion: first",
    "a",
    "running"
  );

  await first();
  const next = await followUp("next", agent, "a", "question: next");

  const previous = await runScoped(readSealJson(seal));

  const oldEvent = {
    created: DateTime.toEpochMillis(present(previous.children[1]).startedAt),
    data: { sessionID },
  };

  await next.enqueue();
  await bus.emit({ ...oldEvent, type: "session.execution.succeeded" });
  await settled(undefined, testSignal());
  const afterOldEvent = await runScoped(readSealJson(seal));
  assert.equal(present(afterOldEvent.children[0]).status, "completed");
  await next.returned();
  const running = await runScoped(readSealJson(seal));
  assert.equal(present(running.children[1]).status, "running");
  await next.deliver();
  await bus.emit({ data: { sessionID }, type: "session.execution.succeeded" });
  await settled(undefined, testSignal());
  const completed = await runScoped(readSealJson(seal));
  assert.equal(present(completed.children[1]).status, "completed");
});

test("directorate_wait: a budget that locks while it waits says to report, not to wait again", () =>
  onVirtualTime(async ({ adjust, entered, load }) => {
    const { call, launch } = await load(repo());

    const contentResult38 = await call("directorate_seal", {
      budget_minutes: 10,
      mode: "standard",
      target: { kind: "local" },
    });

    const seal = sealOf(contentResult38.content);

    await launch(
      "c1",
      "directorate_auditor",
      "lens: correctness\nseal: x\nquestion: q1",
      "a",
      "running"
    );
    // Wait from drain: the live review's budget clock crosses each boundary as its own step, so a wait begun before
    // drain would wake there first, as it should.
    await settled(adjust, testSignal());
    await adjust("6 minutes");
    let returned: string | undefined;

    const waiting = call("directorate_wait", { seal }).then(({ content }) => {
      returned = content;

      return content;
    });

    /** Until wait follows the review, time moves in small steps, so the Auditor's activity checks run as in real time. */
    const followed = Effect.gen(function* followed() {
      assert.equal(returned, undefined, "wait returned before it followed");

      if (entered("directorate_wait.follow")) {
        return true;
      }

      yield* Effect.promise(() => adjust("50 millis"));
      yield* Effect.yieldNow;

      return false;
    }).pipe(Effect.repeat({ until: (isFollowing) => isFollowing }));

    // The budget locks while wait follows the review, not before it starts.
    await runPromise(followed, { signal: testSignal() });
    await adjust("4 minutes");
    const out = await waiting;
    assert.match(out, /^The budget is locked: call directorate_report now/mu);
    assert.doesNotMatch(out, /directorate_wait again/u);
  }));
