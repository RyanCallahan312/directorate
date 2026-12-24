import { test } from "bun:test";
// One review per session: targets, starts and abandons, freshness, coverage, the budget, and the read tools.
import assert from "node:assert/strict";

import { Effect, FileSystem, Path } from "effect";

import { runScoped, scopedTest, writeText, writeTree } from "../effect-test.ts";
import { fixtureGit } from "../git-fixture.ts";
import { harness, present, repo, sealOf, state } from "../harness.ts";
import type {
  PermissionHookEvent,
  SessionHookEvent,
  ToolInput,
} from "../harness.ts";
import { add, onVirtualTime, readSealJson } from "../plugin-support.ts";

test(
  "a whole-file directory target includes unchanged files but excludes files outside it",
  scopedTest(function* directoryTarget() {
    const path = yield* Path.Path;
    const dir = repo();
    yield* writeText(
      path.join(dir, "packages/nested/keep.ts"),
      "export const keep = 1\n"
    );
    fixtureGit(dir, ["add", "packages"]);
    fixtureGit(dir, ["commit", "-qm", "add package"]);
    yield* writeText(
      path.join(dir, "packages/draft.ts"),
      "export const draft = 1\n"
    );

    const { call } = yield* Effect.promise(async () => await harness(dir));
    const target = { kind: "paths", paths: ["packages/"] };

    const { content } = yield* Effect.promise(
      async () => await call("directorate_seal", { target })
    );

    const seal = yield* readSealJson(sealOf(content));
    assert.deepEqual(
      seal.files.map((file: { path: string; status: string }) => [
        file.path,
        file.status,
      ]),
      [
        ["packages/draft.ts", "modified"],
        ["packages/nested/keep.ts", "unchanged"],
      ]
    );

    const diff = yield* Effect.promise(
      async () => await call("directorate_diff", { seal: seal.id })
    );

    assert.match(diff.content, /export const keep = 1/u);
  })
);

test("one review per session; explicit abandon files the prior review", async () => {
  const { call, notices } = await harness(repo());

  const contentResult44 = await call("directorate_seal", {
    mode: "standard",
    target: { kind: "local" },
  });

  const first = sealOf(contentResult44.content);

  await assert.rejects(
    call("directorate_seal", { mode: "standard", target: { kind: "local" } }),
    /already holds an active containment seal/u
  );

  const contentResult45 = await call("directorate_seal", {
    abandon: true,
    mode: "standard",
    target: { kind: "local" },
  });

  const second = sealOf(contentResult45.content);
  assert.notEqual(first, second);

  const prior = await runScoped(readSealJson(first));
  assert.ok(prior.reportedAt && prior.abandoned === true);
  const active = await runScoped(readSealJson(second));
  assert.equal(active.reportedAt, undefined);
  assert.deepEqual(notices, []);
});

test(
  "simultaneous starts in one session seal one review; abandon keeps the active review when the new target fails",
  scopedTest(function* simultaneousStarts() {
    const fs = yield* FileSystem.FileSystem;
    const { call } = yield* Effect.promise(async () => await harness(repo()));

    const start = async () =>
      await call(
        "directorate_seal",
        { target: { kind: "local" } },
        "directorate_liaison",
        "racer"
      );

    const results = yield* Effect.promise(
      async () => await Promise.allSettled([start(), start()])
    );

    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r) => r.status === "rejected");
    assert.equal(won.length, 1);
    assert.equal(lost.length, 1);
    const winner = sealOf(present(won[0]).value.content);
    assert.match(
      String(lost[0]?.reason),
      new RegExp(`already holds an active containment seal ${winner}`, "u")
    );

    const entries = yield* fs.readDirectory(state);

    const seals = yield* Effect.forEach(
      entries.filter((id) => /^directorate-\d{14}-[0-9a-f]{6}$/u.test(id)),
      readSealJson,
      { concurrency: 1 }
    );

    const open = seals.filter(
      (s) => !s.reportedAt && s.ownerSession?.startsWith("ses_racer") === true
    );

    assert.deepEqual(
      open.map((s) => s.id),
      [winner]
    );

    // The new target is resolved before abandon files the active review.
    yield* Effect.promise(async () => {
      await assert.rejects(
        call(
          "directorate_seal",
          { abandon: true, target: { base: "no-such-ref", kind: "range" } },
          "directorate_liaison",
          "racer"
        ),
        /no-such-ref/u
      );
    });
    assert.equal((yield* readSealJson(winner)).reportedAt, undefined);
  })
);

test("recheck reopens a finding whose anchor moved and lets Compliance refute it", async () => {
  const dir = repo();
  const { call } = await harness(dir);

  const contentResult48 = await call("directorate_seal", {
    mode: "standard",
    target: { kind: "local" },
  });

  const seal = sealOf(contentResult48.content);

  await call("directorate_diff", { seal });
  await call(
    "directorate_ledger_add",
    add(seal, { severity: "minor" }),
    "directorate_auditor",
    "scout"
  );
  await call("directorate_ledger_verdict", {
    evidence: ["src/a.ts:2"],
    id: "F1",
    rationale: "r",
    seal,
    verdict: "confirmed",
  });
  await runScoped(
    writeTree(dir, {
      "src/a.ts":
        "export const a = 2\n// guard added\nexport const div = (x: number, y: number) => (y ? x / y : 0)\n",
    })
  );
  await assert.rejects(
    call("directorate_report", { seal }),
    /Protocol hold \(Containment Drift\)/u
  );
  await call("directorate_report", { seal });
  const { content } = await call("directorate_seal", { recheck: seal });
  const rechecked = sealOf(content);
  assert.match(content, /Changed since the earlier review: src\/a.ts/u);
  assert.match(content, /Reopened for re-decision/u);
  await assert.rejects(
    call(
      "directorate_ledger_verdict",
      {
        evidence: ["src/a.ts:3"],
        id: "F1",
        rationale: "r",
        seal: rechecked,
        verdict: "confirmed",
      },
      "directorate_compliance",
      "ref"
    ),
    /anchor does not match/u
  );
  await call(
    "directorate_ledger_verdict",
    {
      evidence: ["src/a.ts:3"],
      id: "F1",
      rationale: "guarded now",
      seal: rechecked,
      verdict: "refuted",
    },
    "directorate_compliance",
    "ref"
  );

  const { content: ledger } = await call("directorate_ledger_list", {
    seal: rechecked,
  });

  assert.match(ledger, /refuted/u);
});

test("coverage: 'reviewed' needs a real reader; auditors keep their own read offsets", async () => {
  const dir = repo();
  await runScoped(
    writeTree(dir, {
      "src/wide.ts": `${Array.from(
        { length: 300 },
        (_, i) => `export const v${i} = "${"x".repeat(400)}"`
      ).join("\n")}\n`,
    })
  );
  const { call } = await harness(dir);

  const contentResult51 = await call("directorate_seal", {
    mode: "standard",
    target: { kind: "local" },
  });

  const seal = sealOf(contentResult51.content);

  const stored = await runScoped(readSealJson(seal));
  const wide = present(stored.regions.find((r) => r.file === "src/wide.ts")).id;

  const contentResult52 = await call(
    "directorate_diff",
    { regions: [wide], seal },
    "directorate_auditor",
    "scoutA"
  );

  const a1 = contentResult52.content;

  assert.match(a1, /\(partial; call again\)/u);

  const contentResult53 = await call(
    "directorate_diff",
    { regions: [wide], seal },
    "directorate_auditor",
    "scoutB"
  );

  const b1 = contentResult53.content;

  assert.doesNotMatch(
    b1,
    /continued from body line/u,
    "auditor B starts at the top, not where auditor A stopped"
  );

  const contentResult54 = await call(
    "directorate_diff",
    { regions: [wide], seal },
    "directorate_auditor",
    "scoutA"
  );

  const a2 = contentResult54.content;

  assert.match(a2, /continued from body line/u);

  const contentResult55 = await call("directorate_coverage", {
    disposition: "reviewed",
    note: "looked fine",
    regions: ["R1"],
    seal,
  });

  const out = contentResult55.content;

  assert.match(out, /R1 recorded as skimmed/u);
});

test("budget: drain denies auditors not compliance; lock strips tools; role-specific budget text; release after report", async () => {
  await onVirtualTime(async ({ adjust, load }) => {
    const { S, call, hooks } = await load(repo());

    const contentResult56 = await call("directorate_seal", {
      budget_minutes: 10,
      mode: "standard",
      target: { kind: "local" },
    });

    const seal = sealOf(contentResult56.content);

    // The Liaison dispatches; an unresolved caller is refused before the budget is checked.
    const ev = (agent: string): PermissionHookEvent => ({
      action: "subagent",
      agent: "directorate_liaison",
      effect: "allow",
      resources: [agent],
      sessionID: S("lead"),
    });

    await adjust("7 minutes");
    const e1 = ev("directorate_auditor");
    await present(hooks["permission.evaluate"])(e1);
    assert.equal(e1.effect, "deny");
    assert.match(present(e1.message), /Directorate evacuation \(drain\)/u);
    const e2 = ev("directorate_compliance");
    await present(hooks["permission.evaluate"])(e2);
    assert.equal(e2.effect, "allow");
    await call(
      "directorate_ledger_add",
      add(seal),
      "directorate_auditor",
      "scout"
    );

    const contentResult57 = await call(
      "directorate_note",
      { kind: "limit", seal, text: "stopped at drain" },
      "directorate_auditor",
      "scout"
    );

    const scoutOut = contentResult57.content;

    assert.match(
      scoutOut,
      /min left.*file surviving candidates now and hand off/u
    );

    // Drain keeps event.system unchanged so the KV-cache prefix holds across normal → drain (tool results carry EVACUATION).
    const drainAt7: SessionHookEvent = {
      agent: "directorate_liaison",
      sessionID: S("lead"),
      system: [],
      tools: {},
    };

    await present(hooks["session.context"])(drainAt7);
    await adjust("1 minute");

    const drainAt8: SessionHookEvent = {
      agent: "directorate_liaison",
      sessionID: S("lead"),
      system: [],
      tools: {},
    };

    await present(hooks["session.context"])(drainAt8);
    assert.deepEqual(
      drainAt7.system,
      drainAt8.system,
      "drain system prompt stays unchanged between turns"
    );
    assert.doesNotMatch(
      drainAt7.system.map((s) => s.text).join("\n"),
      /DIRECTORATE \/\/ EVACUATION|min left/u
    );
    await adjust("3 minutes");

    const lockCtx: SessionHookEvent = {
      agent: "directorate_liaison",
      sessionID: S("lead"),
      system: [],
      tools: {
        directorate_note: {},
        directorate_report: {},
        directorate_seal: {},
        read: {},
        subagent: {},
      },
    };

    await present(hooks["session.context"])(lockCtx);
    assert.match(
      lockCtx.system.at(-1)?.text ?? "",
      /DIRECTORATE \/\/ LOCKDOWN/u
    );
    assert.deepEqual(Object.keys(lockCtx.tools).toSorted(), [
      "directorate_note",
      "directorate_report",
    ]);
    const contentResult58 = await call("directorate_report", { seal });
    const md = contentResult58.content;
    assert.match(md, /time budget ran out/u);

    const afterReport: SessionHookEvent = {
      agent: "directorate_liaison",
      sessionID: S("lead"),
      system: [],
      tools: { read: {}, subagent: {} },
    };

    await present(hooks["session.context"])(afterReport);
    assert.deepEqual(Object.keys(afterReport.tools).toSorted(), [
      "read",
      "subagent",
    ]);
    const e3 = ev("directorate_auditor");
    await present(hooks["permission.evaluate"])(e3);
    assert.equal(e3.effect, "allow");
  });
});

test("a diff read from a model step that began before lockdown records no coverage after it", async () => {
  await onVirtualTime(async ({ adjust, load }) => {
    const { S, call, hooks } = await load(repo());

    const { content } = await call("directorate_seal", {
      budget_minutes: 10,
      target: { kind: "local" },
    });

    const seal = sealOf(content);
    await adjust("7 minutes");

    const drain: SessionHookEvent = {
      agent: "directorate_liaison",
      sessionID: S("lead"),
      system: [],
      tools: { directorate_diff: {}, directorate_report: {} },
    };

    await present(hooks["session.context"])(drain);
    assert.ok("directorate_diff" in drain.tools, "offered during drain");

    // The steps' calls run against those requests' tools, after the budget locked.
    await adjust("4 minutes");
    await assert.rejects(
      call("directorate_diff", { seal }),
      /Directorate lockdown: .* directorate_diff no longer runs\. Call directorate_report now/u
    );
    await assert.rejects(
      call("directorate_diff", { seal }, "directorate_auditor", "scout"),
      /Directorate lockdown: .* directorate_diff no longer runs\. Hand off what you hold now/u
    );
    const stored = await runScoped(readSealJson(seal));
    assert.ok(
      stored.regions.every((r) => !(r.ownerRead === true) && !r.readBy.length),
      "no read receipts after lockdown"
    );

    const report = await call("directorate_report", { seal });
    assert.match(report.content, /status: \*\*partial\*\*/u);

    // A reported seal stays readable.
    const reread = await call("directorate_diff", { seal });
    assert.match(reread.content, /\[coverage 0\//u);
  });
});

test("the report gate does not ask for Seat dispatches during drain", async () => {
  await onVirtualTime(async ({ adjust, load }) => {
    const { call } = await load(repo());

    const { content } = await call("directorate_seal", {
      budget_minutes: 10,
      panel_models: ["prov/alpha"],
      target: { kind: "local" },
    });

    const seal = sealOf(content);
    await call("directorate_diff", { seal });
    await adjust("7 minutes");
    await assert.rejects(
      call("directorate_report", { seal }),
      /Protocol hold \(Seats\).*Seats can no longer be launched or continued during drain/u
    );
    const report = await call("directorate_report", { seal });
    assert.match(report.content, /status: \*\*partial\*\*/u);
  });
});

test("directorate_read, directorate_grep, directorate_ls, directorate_history read the seal, not later edits", async () => {
  const dir = repo();
  const { call } = await harness(dir);

  const contentResult60 = await call("directorate_seal", {
    mode: "standard",
    target: { kind: "local" },
  });

  const seal = sealOf(contentResult60.content);

  await assert.rejects(
    call("directorate_ls", { dir: "../outside", seal }),
    /must be relative to the repository/u
  );
  await runScoped(writeTree(dir, { "src/a.ts": "rewritten\n" }));

  const contentResult61 = await call(
    "directorate_read",
    { path: "src/a.ts", seal },
    "directorate_auditor",
    "scout"
  );

  const r = contentResult61.content;

  assert.match(r, /sealed post-image/u);
  assert.match(r, /2 export const div/u);

  const contentResult62 = await call(
    "directorate_read",
    { path: "src/a.ts", seal, side: "old" },
    "directorate_auditor",
    "scout"
  );

  assert.match(contentResult62.content, /1 export const a = 1/u);

  const contentResult63 = await call(
    "directorate_grep",
    { fixed: true, pattern: "export const b", seal },
    "directorate_auditor",
    "scout"
  );

  assert.match(contentResult63.content, /src\/b.ts:1:export const b = 2/u);

  const contentResult64 = await call(
    "directorate_ls",
    { seal },
    "directorate_auditor",
    "scout"
  );

  assert.match(
    contentResult64.content,
    /2 files at the seal\nsrc\/a.ts\nsrc\/b.ts/u
  );

  const contentResult65 = await call(
    "directorate_history",
    { kind: "log", seal },
    "directorate_auditor",
    "scout"
  );

  assert.match(contentResult65.content, /init/u);
});

test("old-format seals in the store and hook faults never break a session", async () => {
  await runScoped(
    writeTree(state, {
      "directorate-20200101000000-abcdef/seal.json": JSON.stringify({
        createdAt: new Date().toISOString(),
        deadline: new Date().toISOString(),
        id: "directorate-20200101000000-abcdef",
        mode: "standard",
        repo: "/x",
        target: { kind: "local" },
      }),
      "directorate-20200101000001-abcdef/seal.json": "{not json",
    })
  );
  const { S, call, hooks } = await harness(repo());

  const ev: SessionHookEvent = {
    agent: "directorate_liaison",
    sessionID: S("fresh"),
    system: [],
    tools: { read: {} },
  };

  await present(hooks["session.context"])(ev);
  assert.deepEqual(Object.keys(ev.tools), ["read"]);

  const contentResult66 = await call("directorate_seal", {
    mode: "standard",
    target: { kind: "local" },
  });

  sealOf(contentResult66.content);

  await present(hooks["tool.execute.before"])({
    agent: "directorate_liaison",
    id: "x",
    input: null,
    sessionID: S("lead"),
    tool: "subagent",
  });
  await present(hooks["permission.evaluate"])({
    action: "subagent",
    resources: null,
    sessionID: S("lead"),
  });
});

test("directorate_read and directorate_history ask permission for the file too, so a deny rule withholds it", async () => {
  const { call, requests } = await harness(repo(), undefined, undefined, (r) =>
    r.resources.includes("src/b.ts")
  );

  const contentResult67 = await call("directorate_seal", {
    mode: "standard",
    target: { kind: "local" },
  });

  const seal = sealOf(contentResult67.content);

  const contentResult68 = await call("directorate_read", {
    path: "./src/a.ts",
    seal,
  });

  assert.match(contentResult68.content, /export const a = 2/u);
  assert.deepEqual(
    requests.at(-1),
    { action: "directorate_read", resources: [seal, "src/a.ts"] },
    "the decoded path, beside the seal"
  );
  await assert.rejects(
    call("directorate_read", { path: "src/b.ts", seal }),
    /directorate_read denied/u
  );
  await assert.rejects(
    call("directorate_history", { kind: "log", path: "src/b.ts", seal }),
    /directorate_history denied/u
  );
});

test("directorate_diff stays inside OpenCode's output cut (50 KiB, 2,000 lines), so every region counted read was shown", async () => {
  const dir = repo();
  await runScoped(
    writeTree(dir, {
      "src/wide.ts": `${Array.from(
        { length: 1500 },
        (_, i) => `export const v${i} = "${"€".repeat(200)}"`
      ).join("\n")}\n`,
      "src/tall.ts": "\n".repeat(3000),
    })
  );
  const { call } = await harness(dir);

  const contentResult69 = await call("directorate_seal", {
    mode: "standard",
    target: { kind: "local" },
  });

  const seal = sealOf(contentResult69.content);

  let calls = 0;

  const readUntilDone = async (): Promise<void> => {
    if (calls >= 200) {
      return;
    }

    const contentResult70 = await call("directorate_diff", { seal });
    const out = contentResult70.content;
    assert.ok(
      Buffer.byteLength(out) <= 50 * 1024 && out.split("\n").length <= 2000,
      `call ${calls}: ${Buffer.byteLength(out)} bytes, ${out.split("\n").length} lines`
    );
    calls += 1;

    if (!/All regions have been read/u.test(out)) {
      await readUntilDone();
    }
  };

  await readUntilDone();

  const s = await runScoped(readSealJson(seal));
  assert.equal(
    s.regions.filter((r) => r.ownerRead === true).length,
    s.regions.length
  );
  assert.ok(calls > 10, `paged in ${calls} calls`);
});

test(
  "a reported seal pages a long region through from, and saves nothing",
  scopedTest(function* reportedPaging() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = repo();
    yield* fs.writeFileString(
      path.join(dir, "src/wide.ts"),
      `${Array.from(
        { length: 300 },
        (_, i) => `export const v${i} = "${"x".repeat(400)}"`
      ).join("\n")}\n`
    );
    const { call } = yield* Effect.promise(async () => await harness(dir));

    const sealed = yield* Effect.promise(
      async () => await call("directorate_seal", { target: { kind: "local" } })
    );

    const seal = sealOf(sealed.content);

    const wide = present(
      (yield* readSealJson(seal)).regions.find((r) => r.file === "src/wide.ts")
    ).id;

    yield* Effect.promise(async () => {
      await assert.rejects(
        call("directorate_diff", { from: 2, regions: [wide], seal }),
        /is open, so directorate_diff continues long regions by itself/u
      );
    });
    yield* Effect.promise(async () => {
      await assert.rejects(
        call("directorate_report", { seal }),
        /Protocol hold \(Coverage\)/u
      );
    });
    yield* Effect.promise(
      async () => await call("directorate_report", { seal })
    );

    const file = path.join(state, seal, "seal.json");
    const stored = yield* fs.readFileString(file);

    const page = async (input: ToolInput) => {
      const result = await call("directorate_diff", {
        regions: [wide],
        seal,
        ...input,
      });

      return result.content;
    };

    const first = yield* Effect.promise(async () => await page({}));

    const from = new RegExp(
      `\\[${wide} continues: \\d+ more lines; call directorate_diff again with regions \\["${wide}"\\] and from (?<from>\\d+)\\]`,
      "u"
    ).exec(first)?.groups?.["from"];

    assert.ok(from !== undefined && from !== "", first);
    assert.equal(
      yield* Effect.promise(async () => await page({})),
      first,
      "nothing advanced on its own"
    );

    const second = yield* Effect.promise(
      async () => await page({ from: Number(from) })
    );

    assert.match(
      second,
      new RegExp(`continued from body line ${from}\\b`, "u")
    );
    assert.notEqual(second, first);
    assert.equal(
      yield* fs.readFileString(file),
      stored,
      "no receipt or offset was saved"
    );
    yield* Effect.promise(async () => {
      await assert.rejects(
        call("directorate_diff", { from: 2, seal }),
        /pass exactly one region id/u
      );
    });
  })
);
