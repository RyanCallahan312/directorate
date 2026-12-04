import { test } from "bun:test";
// A review's subagent runs: who may dispatch them, how their events reach the review, and launches it stops.
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";

import { DateTime, Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";

import { Seal } from "../../src/seal/record.ts";
import {
  harness,
  permissionEvent,
  present,
  reload,
  repo,
  runEach,
  sealOf,
  settled,
  state,
  testWorld,
} from "../harness.ts";
import type {
  PermissionHookEvent,
  SessionHookEvent,
  ToolBeforeEvent,
} from "../harness.ts";
import { runPromise, testSignal } from "../logs.ts";
import { onVirtualTime, reviseSeal, sealJson } from "../plugin-support.ts";

test("only the Liaison runs a review: other agents cannot dispatch its subagents or call its tools, and do not see them", async () => {
  const { hooks } = await harness(repo());

  const decide = async (
    e: PermissionHookEvent
  ): Promise<[string | undefined, string | undefined]> => {
    await present(hooks["permission.evaluate"])(e);

    return [e.effect, e.message];
  };

  await runEach(
    ["directorate_auditor", "directorate_seat", "directorate_compliance"],
    async (target) => {
      const [effect, message] = await decide(
        permissionEvent("build", "subagent", target)
      );

      assert.equal(effect, "deny", `build may not dispatch ${target}`);
      assert.match(present(message), /Dispatch directorate_liaison/u);

      const resultResult = await decide(
        permissionEvent("directorate_liaison", "subagent", target)
      );

      assert.equal(resultResult[0], "allow");
    }
  );

  await runEach(["directorate_auditor", "directorate_seat"], async (caller) => {
    assert.deepEqual(
      await decide(
        permissionEvent(caller, "subagent", "directorate_compliance")
      ),
      [
        "deny",
        "Only directorate_liaison runs a Directorate review: it seals, reads, dispatches its own Auditors, Seats, and Compliance, and returns the Directive. Dispatch directorate_liaison with the target and focus, and relay its Directive verbatim. If you already dispatched one, send the follow-up to that session instead of starting another. To re-check after fixes, send that session a follow-up asking for a re-check, or dispatch a new Liaison with the seal id from the Directive's Containment line.",
      ],
      `${caller} may not dispatch directorate_compliance`
    );
  });

  const resultResult2 = await decide(
    permissionEvent("build", "subagent", "directorate_liaison")
  );

  assert.equal(resultResult2[0], "allow");

  const resultResult3 = await decide(
    permissionEvent("build", "subagent", "explore")
  );

  assert.equal(resultResult3[0], "allow");

  const resultResult4 = await decide(
    permissionEvent("build", "directorate_ledger_list", "*")
  );

  assert.equal(resultResult4[0], "deny");

  const resultResult5 = await decide(
    permissionEvent("build", "directorate_seal", "*")
  );

  assert.equal(resultResult5[0], "deny");

  const resultResult6 = await decide(
    permissionEvent("build", "directorate_configure", "*")
  );

  assert.equal(resultResult6[0], "allow");

  await runEach(
    [
      "directorate_liaison",
      "directorate_auditor",
      "directorate_compliance",
      "directorate_seat",
    ],
    async (agent) => {
      const resultResult7 = await decide(
        permissionEvent(agent, "directorate_ledger_list", "*")
      );

      assert.equal(resultResult7[0], "allow");
    }
  );

  // A request that names no agent is the session's agent's, as the host resolves it; with neither, it is refused.
  testWorld().sessionAgents.set("ses_primary", "build");

  const resultResult8 = await decide(
    permissionEvent(undefined, "subagent", "directorate_compliance")
  );

  assert.equal(resultResult8[0], "deny");

  const resultResult9 = await decide(
    permissionEvent(undefined, "directorate_seal", "*")
  );

  assert.equal(resultResult9[0], "deny");
  testWorld().sessionAgents.set("ses_primary", "directorate_liaison");

  const resultResult10 = await decide(
    permissionEvent(undefined, "subagent", "directorate_compliance")
  );

  assert.equal(resultResult10[0], "allow");
  testWorld().sessionAgents.delete("ses_primary");

  const resultResult11 = await decide(
    permissionEvent(undefined, "subagent", "directorate_compliance")
  );

  assert.equal(
    resultResult11[0],
    "deny",
    "an unknown caller may not dispatch the Liaison's agents"
  );

  const [unnamedEffect, unnamedMessage] = await decide(
    permissionEvent(undefined, "directorate_seal", "*")
  );

  assert.equal(
    unnamedEffect,
    "deny",
    "an unknown caller may not use the review harness"
  );
  assert.match(present(unnamedMessage), /Dispatch directorate_liaison/u);

  const unnamedLiaison = await decide(
    permissionEvent(undefined, "subagent", "directorate_liaison")
  );

  assert.equal(unnamedLiaison[0], "allow", "anyone may dispatch the Liaison");

  const unnamedOther = await decide(
    permissionEvent(undefined, "directorate_configure", "*")
  );

  assert.equal(unnamedOther[0], "allow", "other tools are left to the rules");

  const [, message] = await decide(
    permissionEvent("build", "subagent", "directorate_compliance")
  );

  assert.match(
    present(message),
    /verbatim.*If you already dispatched one, send the follow-up to that session/u
  );

  const tools: SessionHookEvent["tools"] = {
    directorate_configure: {},
    directorate_ledger_list: {},
    directorate_report: {},
    directorate_seal: {},
    read: {},
    subagent: {},
  };

  // Every request kind gets the same tools, so compaction and generate keep the session's prompt-cache prefix.
  await runEach(
    ["context", "compaction", "generate"] as const,
    async (kind) => {
      const primary: SessionHookEvent = {
        agent: "build",
        sessionID: "ses_primary",
        system: [],
        tools: { ...tools },
      };

      await present(hooks[`session.${kind}`])(primary);
      assert.deepEqual(
        Object.keys(primary.tools).toSorted(),
        ["directorate_configure", "read", "subagent"],
        kind
      );
    }
  );

  const liaison: SessionHookEvent = {
    agent: "directorate_liaison",
    sessionID: "ses_liaison",
    system: [],
    tools: { ...tools },
  };

  await present(hooks["session.context"])(liaison);
  assert.deepEqual(Object.keys(liaison.tools), Object.keys(tools));

  for (const agent of [
    "directorate_auditor",
    "directorate_seat",
    "directorate_compliance",
  ]) {
    assert.match(
      readFileSync(
        new URL(`../../agents/${agent}.md`, import.meta.url),
        "utf-8"
      ),
      /^hidden: true$/mu,
      `${agent} is not offered to other agents`
    );
  }
});

test("child events: a failure reported by the subagent tool beats an earlier idle event", async () => {
  const { S, call, launch, bus } = await harness(repo());

  const contentResult40 = await call("directorate_seal", {
    mode: "default",
    target: { kind: "local" },
  });

  const seal = sealOf(contentResult40.content);

  const fin = await launch(
    "c1",
    "directorate_auditor",
    "seal: x\nquestion: q1",
    "a",
    "failed"
  );

  await bus.emit({ data: { sessionID: S("a") }, type: "session.idle" });
  await fin();
  assert.equal(present(sealJson(seal).children[0]).status, "failed");
});

test("parallel launches with the same description link even when the second launch creates and returns first", async () => {
  const { S, call, hooks, bus } = await harness(repo());

  const contentResult41 = await call("directorate_seal", {
    mode: "default",
    target: { kind: "local" },
  });

  const seal = sealOf(contentResult41.content);

  const before = async (id: string) => {
    const event: ToolBeforeEvent = {
      agent: "directorate_liaison",
      id,
      input: {
        agent: "directorate_auditor",
        description: "Check correctness",
        prompt: `question: ${id}`,
      },
      sessionID: S("lead"),
      tool: "subagent",
    };

    await present(hooks["tool.execute.before"])(event);

    return present(event.input?.description);
  };

  const titleA = await before("c1");
  const titleB = await before("c2");
  assert.notEqual(titleA, titleB);

  const create = async (child: string, title: string) => {
    testWorld().parents.set(S(child), S("lead"));
    await bus.emit({
      data: {
        agent: "directorate_auditor",
        parentID: S("lead"),
        sessionID: S(child),
        title,
      },
      type: "session.created",
    });
  };

  const returned = (id: string, child: string) =>
    present(hooks["tool.execute.after"])({
      id,
      result: {
        metadata: { metadata: { sessionID: S(child), status: "running" } },
      },
      sessionID: S("lead"),
      status: "completed",
      tool: "subagent",
    });

  await create("b", titleB);
  await returned("c2", "b");
  await create("a", titleA);
  assert.deepEqual(
    sealJson(seal).children.map((c) => [c.call, c.session, c.status]),
    [
      ["c1", S("a"), "running"],
      ["c2", S("b"), "running"],
    ]
  );
  // The child finishes before the subagent tool returns; a background "running" result does not undo it.
  await bus.emit({ data: { sessionID: S("a") }, type: "session.idle" });
  await returned("c1", "a");
  await bus.emit({ data: { sessionID: S("b") }, type: "session.idle" });
  assert.deepEqual(
    sealJson(seal).children.map((c) => c.status),
    ["completed", "completed"]
  );
});

test("after a plugin reload, a child's events reach its review through the parent session's record", async () => {
  const dir = repo();
  const h1 = await harness(dir, "kids");

  const contentResult42 = await h1.call("directorate_seal", {
    mode: "default",
    target: { kind: "local" },
  });

  const seal = h1.sealOf(contentResult42.content);

  await h1.launch("c1", "directorate_auditor", "question: q1", "a", "running");
  const h2 = await harness(dir, "kids");
  await h2.bus.emit({
    data: { error: { message: "execution failed" }, sessionID: h2.S("a") },
    type: "session.execution.failed",
  });
  assert.equal(present(sealJson(seal).children[0]).status, "failed");
});

test("a child still reports completion after a Liaison takeover and plugin reload", async () => {
  const first = await harness(repo(), "takeover");

  const { content } = await first.call("directorate_seal", {
    target: { kind: "local" },
  });

  const seal = sealOf(content);
  const lead = first.S("lead");

  assert.equal(first.world.entries.get(lead)?.has("directorate-seal"), true);

  const returned = await first.launch(
    "c1",
    "directorate_auditor",
    "question: q1",
    "a",
    "running"
  );

  await returned();
  await first.call(
    "directorate_seal",
    { resume: seal },
    "directorate_liaison",
    "next"
  );
  // The takeover can reply before the former owner's Binding clears its marker.
  await settled(undefined, testSignal());

  assert.equal(
    first.world.entries.get(lead)?.has("directorate-seal"),
    false,
    "the former Liaison's seal marker was cleared"
  );
  assert.equal(present(sealJson(seal).children[0]).status, "running");

  const reloaded = await reload(first);
  await reloaded.bus.emit({
    data: { sessionID: first.S("a") },
    type: "session.execution.succeeded",
  });
  assert.equal(present(sealJson(seal).children[0]).status, "completed");
});

test("a launch the Directive was filed before it linked is stopped when its child appears", async () => {
  const { S, bus, call, hooks, interrupted } = await harness(repo());

  const { content } = await call("directorate_seal", {
    target: { kind: "local" },
  });

  const seal = sealOf(content);

  const event: ToolBeforeEvent = {
    agent: "directorate_liaison",
    id: "late",
    input: { agent: "directorate_auditor", description: "late", prompt: "q" },
    sessionID: S("lead"),
    tool: "subagent",
  };

  await present(hooks["tool.execute.before"])(event);

  // Each gate pushes back once; the Directive is filed with the launch still unlinked.
  await assert.rejects(
    call("directorate_report", { seal }),
    /Protocol hold \(Coverage\)/u
  );
  await assert.rejects(
    call("directorate_report", { seal }),
    /Protocol hold \(Active Personnel\)/u
  );
  await call("directorate_report", { seal });
  assert.ok(sealJson(seal).reportedAt);
  assert.deepEqual(interrupted, []);
  await bus.emit({
    data: {
      agent: "directorate_auditor",
      parentID: S("lead"),
      sessionID: S("late"),
      title: event.input?.description,
    },
    type: "session.created",
  });
  assert.deepEqual(interrupted, [S("late")]);
});

test("a launch the Directive was filed before it linked is stopped, not adopted, after the Liaison seals a new review", async () => {
  const { S, bus, call, hooks, interrupted } = await harness(repo());

  const { content } = await call("directorate_seal", {
    target: { kind: "local" },
  });

  const seal = sealOf(content);

  const launch = (id: string): ToolBeforeEvent => ({
    agent: "directorate_liaison",
    id,
    input: { agent: "directorate_auditor", description: id, prompt: "q" },
    sessionID: S("lead"),
    tool: "subagent",
  });

  const late = launch("late");
  await present(hooks["tool.execute.before"])(late);
  await present(hooks["tool.execute.before"])(launch("missed"));

  // Each gate pushes back once; the Directive is filed with both launches still unlinked.
  await assert.rejects(
    call("directorate_report", { seal }),
    /Protocol hold \(Coverage\)/u
  );
  await assert.rejects(
    call("directorate_report", { seal }),
    /Protocol hold \(Active Personnel\)/u
  );
  await call("directorate_report", { seal });

  const replacement = await call("directorate_seal", {
    target: { kind: "local" },
  });

  const next = sealOf(replacement.content);

  await bus.emit({
    data: {
      agent: "directorate_auditor",
      parentID: S("lead"),
      sessionID: S("late"),
      title: late.input?.description,
    },
    type: "session.created",
  });
  // A child whose session.created was missed: only the subagent tool's result names it.
  await present(hooks["tool.execute.after"])({
    id: "missed",
    result: {
      content: `<subagent sessionID="${S("missed")}" state="running">`,
      metadata: { metadata: { sessionID: S("missed"), status: "running" } },
    },
    sessionID: S("lead"),
    status: "completed",
    tool: "subagent",
  });
  assert.deepEqual(interrupted, [S("late"), S("missed")]);
  assert.deepEqual(sealJson(next).children, []);
});

test("a subagent launch rejected before it runs (a drain denial) leaves no failed child", () =>
  onVirtualTime(async ({ adjust, load }) => {
    const { S, call, hooks } = await load(repo());

    const { content } = await call("directorate_seal", {
      budget_minutes: 10,
      target: { kind: "local" },
    });

    const seal = sealOf(content);
    await adjust("7 minutes");

    // OpenCode runs execute.before, then the subagent tool, which asks permission (and is denied during drain).
    await present(hooks["tool.execute.before"])({
      agent: "directorate_liaison",
      id: "denied",
      input: { agent: "directorate_auditor", description: "late", prompt: "q" },
      sessionID: S("lead"),
      tool: "subagent",
    });
    assert.equal(present(sealJson(seal).children[0]).status, "launching");
    await present(hooks["tool.execute.after"])({
      error: { message: "Subagent denied: directorate_auditor" },
      id: "denied",
      sessionID: S("lead"),
      status: "error",
      tool: "subagent",
    });
    assert.deepEqual(sealJson(seal).children, []);
  }));

test(
  "the deadline filing reads a reported seal once and still files an overdue one",
  { timeout: 10_000 },
  async () => {
    const dir = repo();
    const start = Date.now();

    /** Moves a seal's window (start and deadline) back to the start; `reopen` drops its report too, as no reported seal could. */
    const overdue = (id: string, reopen = false) => {
      reviseSeal(id, (s) =>
        Seal.make({
          ...s,
          createdAt: DateTime.makeUnsafe(start),
          deadline: DateTime.makeUnsafe(start),
          reportedAt: reopen ? undefined : s.reportedAt,
        })
      );
    };

    await runPromise(
      Effect.gen(function* deadlineTest() {
        yield* TestClock.setTime(start);
        const run = Effect.runPromiseWith(yield* Effect.context());
        const h = yield* Effect.tryPromise(() => harness(dir, "reread", run));

        // A second apart, so the newest-first sweep meets them in reverse.
        const sealIn = (session: string, minutes: number) =>
          Effect.tryPromise(() =>
            h.call(
              "directorate_seal",
              { budget_minutes: minutes, target: { kind: "local" } },
              "directorate_liaison",
              session
            )
          ).pipe(
            Effect.map((r) => h.sealOf(r.content)),
            Effect.tap(() => TestClock.adjust("1 second"))
          );

        const first = yield* sealIn("first", 2);
        const second = yield* sealIn("second", 60);
        const done = yield* sealIn("lead", 60);

        // Each gate pushes back once.
        for (let i = 0; i < 3; i += 1) {
          yield* Effect.tryPromise(() =>
            h.call("directorate_report", { seal: done })
          ).pipe(Effect.ignore);
        }

        assert.ok(sealJson(done).reportedAt);
        yield* Scope.close(h.scope, Exit.void);
        yield* TestClock.adjust("5 minutes");

        const reloaded = yield* Effect.tryPromise(() =>
          harness(dir, "reread", run)
        );

        // Advancing past the tap's opening gap would time out real filesystem work unrelated to the filing.
        const afterSweep = Effect.promise((signal) =>
          settled(undefined, signal)
        );

        yield* afterSweep;

        const notices = (
          count: number,
          tries = 50
        ): Effect.Effect<readonly string[]> =>
          reloaded.notices.length >= count || tries === 0
            ? Effect.succeed(reloaded.notices)
            : TestClock.adjust("30 seconds").pipe(
                Effect.andThen(afterSweep),
                Effect.andThen(Effect.suspend(() => notices(count, tries - 1)))
              );

        assert.match(
          (yield* notices(1)).join("\n"),
          new RegExp(`the directive for ${first}`, "u")
        );

        // A sweep that read the reported seal again would now file it, before the second.
        overdue(done, true);
        overdue(second);

        const seen = yield* notices(2);
        assert.equal(seen.length, 2);
        assert.match(
          present(seen[1]),
          new RegExp(`the directive for ${second}`, "u")
        );
        assert.equal(sealJson(done).reportedAt, undefined);
        yield* Scope.close(reloaded.scope, Exit.void);
      }).pipe(Effect.provide(TestClock.layer())),
      { signal: testSignal() }
    );
  }
);

test("hooks write the seal only for changes: unrelated subagents and running auditors' tool calls leave it alone", async () => {
  const { S, call, launch, hooks, bus } = await harness(repo());

  const contentResult43 = await call("directorate_seal", {
    mode: "default",
    target: { kind: "local" },
  });

  const seal = sealOf(contentResult43.content);

  const fin = await launch(
    "c1",
    "directorate_auditor",
    "seal: x\nquestion: q1",
    "a",
    "running"
  );

  await fin();
  const inode = () => statSync(path.join(state, seal, "seal.json")).ino;
  const before = inode();
  await bus.emit({ data: { sessionID: S("lead") }, type: "session.idle" });
  await present(hooks["tool.execute.before"])({
    agent: "directorate_liaison",
    id: "e1",
    input: { agent: "explore", prompt: "look around" },
    sessionID: S("lead"),
    tool: "subagent",
  });
  await present(hooks["tool.execute.after"])({
    id: "e1",
    result: {
      content: `<subagent sessionID="${S("x")}" state="completed">`,
      metadata: { metadata: { sessionID: S("x"), status: "completed" } },
    },
    sessionID: S("lead"),
    status: "completed",
    tool: "subagent",
  });
  await present(hooks["tool.execute.before"])({
    agent: "directorate_auditor",
    id: "r1",
    input: {},
    messageID: "m",
    sessionID: S("a"),
    tool: "directorate_read",
  });
  assert.equal(inode(), before, "seal.json was not rewritten");
  assert.deepEqual(
    sealJson(seal).children.map((c) => c.call),
    ["c1"]
  );
});
