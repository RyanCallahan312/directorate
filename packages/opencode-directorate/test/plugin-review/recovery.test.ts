// Ledger listing and review recovery: what a reload or restart finds of each session's review, and re-checks.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { DateTime, Deferred, Effect, Exit, Schema, Scope } from "effect";
import { TestClock } from "effect/testing";

import { Seal, SealJson } from "../../src/seal/record.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { Recovery } from "../../src/workflow/review/custody.ts";
import {
  dirs,
  harness,
  present,
  repo,
  sealOf,
  state,
  testWorld,
} from "../harness.ts";
import type { SessionHookEvent } from "../harness.ts";
import { runPromise } from "../logs.ts";
import {
  LIAISON,
  add,
  idled,
  onVirtualTime,
  openReview,
  reviseSeal,
  sealJson,
  virtual,
} from "../plugin-support.ts";

test("ledger listing is repository-local, including outside Git", async () => {
  const first = await harness(repo());
  const second = await harness(repo());

  const makeSeal = async (h: typeof first) => {
    const { content } = await h.call("directorate_seal", {
      target: { kind: "local" },
    });

    return sealOf(content);
  };

  const own = await makeSeal(first);
  const other = await makeSeal(second);
  const { content } = await first.call("directorate_ledger_list", {});
  assert.ok(content.includes(own));
  assert.ok(!content.includes(other));

  const dir = mkdtempSync(path.join(tmpdir(), "directorate-no-repo-"));
  dirs.push(dir);
  const outside = await harness(dir);
  const empty = await outside.call("directorate_ledger_list", {});
  assert.equal(
    empty.content,
    "No Directorate seals found for this repository."
  );
});

test("ledger listing names the most recently reported seal, however many newer seals are unreported", async () => {
  const h = await harness(repo());

  const { content } = await h.call("directorate_seal", {
    target: { kind: "local" },
  });

  const base = sealJson(h.sealOf(content));

  const put = (seal: string, reportedAt?: string) => {
    const id = SealIdSchema.make(seal);
    mkdirSync(path.join(state, id));
    writeFileSync(
      path.join(state, id, "seal.json"),
      Schema.encodeSync(SealJson)(
        Seal.make({
          ...base,
          id,
          reportedAt:
            reportedAt === undefined
              ? undefined
              : DateTime.makeUnsafe(reportedAt),
        })
      )
    );
  };

  // Reported in the reverse of their creation order, then buried under newer unreported seals.
  const later = "directorate-20250101000000-a00001";
  put(later, "2025-03-02T00:00:00.000Z");
  put("directorate-20250102000000-a00002", "2025-03-01T00:00:00.000Z");

  for (let i = 0; i < 10; i += 1) {
    put(`directorate-2099010100000${i}-b0000${i}`);
  }

  const listed = await h.call("directorate_ledger_list", {});
  assert.match(
    listed.content,
    new RegExp(
      `^Latest reported seal \\(re-check this one\\): \`${later}\``,
      "u"
    )
  );
});

test("after a plugin reload, the session's unreported seal is found even after an abandon; strangers are not bound", () =>
  onVirtualTime(async ({ adjust, load }) => {
    const dir = repo();
    const h1 = await load(dir, "reload");
    await h1.call("directorate_seal", {
      mode: "default",
      target: { kind: "local" },
    });

    const contentResult59 = await h1.call("directorate_seal", {
      abandon: true,
      budget_minutes: 10,
      mode: "default",
      target: { kind: "local" },
    });

    h1.sealOf(contentResult59.content);

    await adjust("11 minutes");
    const h2 = await load(dir, "reload");

    const mine: SessionHookEvent = {
      agent: "directorate_liaison",
      sessionID: h2.S("lead"),
      system: [],
      tools: { directorate_report: {}, read: {} },
    };

    await present(h2.hooks["session.context"])(mine);
    assert.deepEqual(
      Object.keys(mine.tools),
      ["directorate_report"],
      "locked after reload"
    );

    const stranger: SessionHookEvent = {
      agent: "directorate_liaison",
      sessionID: "someone-else",
      system: [],
      tools: { read: {} },
    };

    await present(h2.hooks["session.context"])(stranger);
    assert.deepEqual(Object.keys(stranger.tools), ["read"]);
  }));

test(
  "standalone reviews resume the existing seal after a reload without resetting the budget",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load, sweep }) => {
      const dir = repo();
      const h = await load(dir, "review-recovery");
      await h.createSession("caller", "build");
      const seal = await openReview(h);
      h.projectOutcome("started");
      const { deadline } = sealJson(seal);

      const reloaded = await load(dir, "review-recovery");
      await sweep();
      assert.equal(reloaded.synthetics.length, 0, "the Liaison is running");

      reloaded.projectOutcome("succeeded");
      await sweep();
      assert.equal(reloaded.synthetics.length, 1);
      assert.equal(reloaded.synthetics[0]?.sessionID, h.S("lead"));
      assert.match(
        reloaded.synthetics[0]?.text ?? "",
        new RegExp(`existing Directorate review ${seal}`, "u")
      );
      assert.deepEqual(sealJson(seal).deadline, deadline);
      assert.equal(sealJson(seal).recovery?.admitted, true);

      const again = await load(dir, "review-recovery");
      await sweep();
      assert.equal(
        again.synthetics.length,
        0,
        "no duplicate while the wake is queued"
      );
      await again.projectLatest("lead", false).delivery;
      again.projectOutcome("started");
      // The next restart cut off the recovered turn.
      testWorld().executing.delete(h.S("lead"));

      const restarted = await load(dir, "review-recovery");
      await sweep();
      assert.equal(restarted.synthetics.length, 1);
      assert.notEqual(restarted.synthetics[0]?.id, reloaded.synthetics[0]?.id);
      assert.deepEqual(sealJson(seal).deadline, deadline);

      await restarted.call("directorate_diff", { seal });
      await restarted.call("directorate_report", { seal });
      assert.equal(restarted.synthetics.at(-1)?.sessionID, again.S("caller"));
      assert.match(
        restarted.synthetics.at(-1)?.text ?? "",
        /finished the recovered review/u
      );
    })
);

test(
  "standalone reviews resume a Liaison a restart left mid-turn",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load, sweep }) => {
      const dir = repo();
      const h = await load(dir, "review-orphaned");
      await h.createSession("caller", "build");
      const seal = await openReview(h);
      h.projectOutcome("started");

      const restarted = await load(dir, "review-orphaned");
      // The turn began and never ended, and nothing is executing it: the server stopped under it.
      testWorld().executing.delete(h.S("lead"));
      await sweep();
      assert.deepEqual(
        restarted.synthetics.map((sent) => sent.sessionID),
        [h.S("lead")]
      );
      assert.equal(sealJson(seal).recovery?.admitted, true);
    })
);

test(
  "standalone reviews leave a Liaison executing a turn that began in the millisecond two others settled",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load, sweep }) => {
      const dir = repo();
      const h = await load(dir, "review-stamps");
      await h.createSession("caller", "build");
      const seal = await openReview(h);
      h.projectOutcome("started");

      const restarted = await load(dir, "review-stamps");
      restarted.projectOutcome("succeeded");
      restarted.projectOutcome("started");
      restarted.projectOutcome("succeeded");
      // Stamped with this millisecond, the start looks older than the last end, which landed a millisecond past it.
      restarted.projectOutcome("started");
      await sweep();
      assert.equal(restarted.synthetics.length, 0, "the Liaison is running");
      assert.equal(sealJson(seal).recovery, undefined);

      restarted.projectOutcome("succeeded");
      await sweep();
      assert.deepEqual(
        restarted.synthetics.map((sent) => sent.sessionID),
        [h.S("lead")]
      );
    })
);

test(
  "standalone review recovery does not re-arm a review the user interrupted, until an explicit resume",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load, sweep }) => {
      const dir = repo();
      const h = await load(dir, "review-halted");
      await h.createSession("caller", "build");
      const seen = await openReview(h, "seen");
      const unseen = await openReview(h, "unseen");

      h.projectOutcome("started", "seen");
      await h.bus.emit({
        created: h.projectOutcome("interrupted", "seen"),
        data: { reason: "user", sessionID: h.S("seen") },
        type: "session.execution.interrupted",
      });
      assert.equal(sealJson(seen).halted, true);
      // A compaction, or a turn about something else, then succeeds: the host's last outcome is a success.
      idled(h, "seen");

      const reloaded = await load(dir, "review-halted");
      // The plugin was away for this interruption, and the same kind of turn followed it.
      reloaded.projectOutcome("started", "unseen");
      reloaded.projectOutcome("interrupted", "unseen");
      idled(reloaded, "unseen");
      await sweep();
      assert.equal(reloaded.synthetics.length, 0);
      assert.equal(sealJson(unseen).halted, true);

      await reloaded.call(
        "directorate_seal",
        { resume: seen },
        LIAISON,
        "seen"
      );
      assert.equal(sealJson(seen).halted, false);
      idled(reloaded, "seen");

      const resumed = await load(dir, "review-halted");
      await sweep();
      assert.deepEqual(
        resumed.synthetics.map((sent) => sent.sessionID),
        [h.S("seen")]
      );

      await resumed.projectLatest("seen", false).delivery;
      const stoppedAgain = await load(dir, "review-halted");
      stoppedAgain.projectOutcome("started", "seen");
      stoppedAgain.projectOutcome("interrupted", "seen");
      idled(stoppedAgain, "seen");
      await sweep();
      assert.equal(stoppedAgain.synthetics.length, 0);
      assert.equal(sealJson(seen).halted, true);
    })
);

test(
  "standalone review recovery never sends again a wake whose admission is uncertain, and records one the host's history shows",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load, sweep }) => {
      const dir = repo();
      const h = await load(dir, "review-intent");
      await h.createSession("caller", "build");
      const seal = await openReview(h);
      idled(h);
      const id = SessionMessage.ID.create();
      const intent = Recovery.make({ id, ownerSession: h.S("lead") });

      // As a crash after the intent was saved and before the host's admission was saved leaves it: whether the wake
      // reached the host is uncertain, so it is never sent again; an explicit resume or the deadline filing goes on.
      reviseSeal(seal, (s) => Seal.make({ ...s, recovery: intent }));
      const unsent = await load(dir, "review-intent");
      await sweep();
      assert.equal(
        unsent.synthetics.length,
        0,
        "a recovery wake whose admission is uncertain is never sent again"
      );
      assert.equal(sealJson(seal).recovery?.id, id);
      assert.equal(sealJson(seal).recovery?.admitted, undefined);
      await sweep();
      assert.equal(unsent.synthetics.length, 0, "not on a later sweep either");

      // The host had admitted it after all: the Liaison ran it and idled again, and its history shows the wake.
      const admittedWake = {
        delivery: "queue" as const,
        id,
        payload: { text: `Continue the existing Directorate review ${seal}` },
        sessionID: Session.ID.make(h.S("lead")),
        time: { created: DateTime.nowUnsafe() },
        type: "synthetic" as const,
      };

      testWorld().inbox.items.push(admittedWake);
      await unsent.promote(admittedWake);
      idled(unsent);
      const unacknowledged = await load(dir, "review-intent");
      await sweep();
      assert.equal(unacknowledged.synthetics.length, 0);
      assert.equal(sealJson(seal).recovery?.admitted, true);
    })
);

test(
  "a recovered review sees the runs that finished, or were orphaned, while no plugin instance was listening",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load, sweep }) => {
      const dir = repo();
      const h = await load(dir, "review-children");
      await h.createSession("caller", "build");
      const seal = await openReview(h);
      h.projectOutcome("started");

      const start = async (child: string) => {
        const returned = await h.launch(
          `call-${child}`,
          "directorate_auditor",
          `question: is ${child} safe?`,
          child,
          "running"
        );

        await returned();
        h.projectOutcome("started", child);
      };

      // One at a time: each launch takes the seal lock.
      await start("finished");
      await start("orphaned");
      await start("working");
      await start("finishes-on-wait");

      const status = (child: string) => {
        const found = sealJson(seal).children.find(
          (run) => run.session === h.S(child)
        );

        return found?.status;
      };

      assert.equal(status("finished"), "running");

      const reloaded = await load(dir, "review-children");
      reloaded.projectOutcome("succeeded", "finished");
      testWorld().executing.delete(h.S("orphaned"));
      reloaded.completeOnWait("finishes-on-wait");
      await sweep();
      assert.equal(status("finished"), "completed");
      assert.equal(status("orphaned"), "failed");
      assert.equal(status("working"), "running");
      assert.equal(status("finishes-on-wait"), "completed");
      assert.equal(reloaded.synthetics.length, 0, "the Liaison is running");
    })
);

test(
  "review recovery settles a follow-up whose delivery and completion happened during reload",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load, sweep }) => {
      const dir = repo();
      const h = await load(dir, "review-child-follow-up");
      const seal = await openReview(h);
      h.projectOutcome("started");

      const returned = await h.launch(
        "first",
        "directorate_auditor",
        "question: first?",
        "child",
        "running"
      );

      await returned();
      h.projectOutcome("started", "child");
      await h.bus.emit({
        created: h.projectOutcome("succeeded", "child"),
        data: { sessionID: h.S("child") },
        type: "session.execution.succeeded",
      });

      const followUp = await h.followUp(
        "next",
        "directorate_auditor",
        "child",
        "question: next?"
      );

      await followUp.enqueue();
      await followUp.returned();

      const run = () =>
        present(sealJson(seal).children.find((child) => child.call === "next"));

      assert.equal(run().followUp?.delivered, undefined);

      const reloaded = await load(dir, "review-child-follow-up");
      await sweep();
      assert.notEqual(
        run().status,
        "completed",
        "the earlier success does not settle queued input"
      );

      followUp.projectDelivery();
      idled(reloaded, "child");
      // A later failure is not the follow-up's outcome.
      reloaded.projectOutcome("failed", "child");
      await sweep();
      assert.equal(run().followUp?.delivered, true);
      assert.equal(run().status, "completed");
    })
);

test(
  "standalone review recovery stays inside its location and leaves archived, reverted, and reassigned Liaisons alone",
  { timeout: 30_000 },
  () =>
    virtual(async ({ load, sweep }) => {
      const dir = repo();
      const h = await load(dir, "review-bounds");
      const elsewhere = `${dir}-elsewhere`;
      await h.createSession("caller", "build");
      const seals = new Map<string, string>();

      const open = async (name: string) => {
        seals.set(name, await openReview(h, name));
        idled(h, name);
      };

      await open("moved");
      await open("archived");
      await open("reverted");
      await open("reassigned");
      await open("ok");

      const record = (name: string) =>
        present(testWorld().sessionRecords.get(h.S(name)));

      testWorld().movedSessions.set(h.S("moved"), elsewhere);
      testWorld().sessionRecords.set(h.S("archived"), {
        ...record("archived"),
        time: { ...record("archived").time, archived: DateTime.nowUnsafe() },
      });
      testWorld().sessionRecords.set(h.S("reverted"), {
        ...record("reverted"),
        revert: { messageID: SessionMessage.ID.create() },
      });
      // Its session now records another review.
      testWorld()
        .entries.get(h.S("reassigned"))
        ?.set("directorate-seal", `Active seal ${present(seals.get("ok"))}.`);

      const reloaded = await load(dir, "review-bounds");
      await sweep();
      assert.deepEqual(
        reloaded.synthetics.map((sent) => sent.sessionID),
        [h.S("ok")]
      );

      for (const name of ["moved", "archived", "reverted", "reassigned"]) {
        assert.equal(sealJson(present(seals.get(name))).recovery, undefined);
      }

      // The recovered review's caller has moved on: its Directive is not sent after it.
      const ok = present(seals.get("ok"));
      testWorld().movedSessions.set(h.S("caller"), elsewhere);
      await reloaded.call("directorate_diff", { seal: ok }, LIAISON, "ok");
      await reloaded.call("directorate_report", { seal: ok }, LIAISON, "ok");
      assert.equal(reloaded.synthetics.length, 1);
    })
);

test(
  "review recovery wakes a stalled review a previous boot of this server left, whatever process it names",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load, sweep }) => {
      const dir = repo();
      const h = await load(dir, "review-previous-boot");
      await h.createSession("caller", "build");
      const seal = await openReview(h);
      assert.equal(sealJson(seal).pid, process.pid);
      // The Liaison's turn started and never ended here: the restart left it stalled.
      h.projectOutcome("started");
      testWorld().executing.delete(h.S("lead"));
      // One server holds the state root: a seal naming another process, live or not, is a previous boot's.
      reviseSeal(seal, (s) => Seal.make({ ...s, pid: process.ppid }));

      const reloaded = await load(dir, "review-previous-boot");
      await sweep();
      assert.equal(reloaded.synthetics.length, 1);
      assert.equal(sealJson(seal).recovery?.ownerSession, h.S("lead"));
    })
);

test(
  "a review's own clock files an overdue seal after a three-day shutdown",
  { timeout: 10_000 },
  async () => {
    const dir = repo();
    const start = Date.now();
    await runPromise(
      Effect.gen(function* deadlineTest() {
        yield* TestClock.setTime(start);
        const run = Effect.runPromiseWith(yield* Effect.context());
        const h = yield* Effect.tryPromise(() => harness(dir, undefined, run));

        const result = yield* Effect.tryPromise(() =>
          h.call("directorate_seal", {
            budget_minutes: 2,
            mode: "default",
            target: { kind: "local" },
          })
        );

        const seal = h.sealOf(result.content);
        assert.equal(
          DateTime.toEpochMillis(sealJson(seal).deadline),
          start + 120_000
        );
        yield* Scope.close(h.scope, Exit.void);
        yield* TestClock.adjust("3 days");
        assert.equal(sealJson(seal).reportedAt, undefined);

        const reloaded = yield* Effect.tryPromise(() =>
          harness(dir, undefined, run)
        );

        yield* TestClock.adjust("30 seconds");
        assert.match(
          yield* Deferred.await(reloaded.notified),
          /<intervened\/filed> the directive.*did not report before lockdown/u
        );
        assert.deepEqual(h.notices, [], "the closed plugin did not file it");
        assert.equal(sealJson(seal).autoReported, true);
        assert.ok(
          DateTime.toEpochMillis(present(sealJson(seal).reportedAt)) >=
            start + 240_000
        );
        assert.match(
          readFileSync(path.join(state, seal, "report.md"), "utf-8"),
          /status: \*\*partial\*\*/u
        );
        yield* Scope.close(reloaded.scope, Exit.void);
      }).pipe(Effect.provide(TestClock.layer()))
    );
  }
);

test(
  "the review sealed by the instance of another repository files itself when overdue after a reload",
  { timeout: 10_000 },
  async () => {
    const here = repo();
    const there = repo();
    const start = Date.now();
    await runPromise(
      Effect.gen(function* deadlineTest() {
        yield* TestClock.setTime(start);
        const run = Effect.runPromiseWith(yield* Effect.context());
        const h = yield* Effect.tryPromise(() => harness(here, "xrepo", run));

        const result = yield* Effect.tryPromise(() =>
          h.call("directorate_seal", {
            budget_minutes: 2,
            repo: there,
            target: { kind: "local" },
          })
        );

        const seal = h.sealOf(result.content);
        assert.equal(sealJson(seal).host, here);
        yield* Scope.close(h.scope, Exit.void);
        yield* TestClock.adjust("1 hour");

        const reloaded = yield* Effect.tryPromise(() =>
          harness(here, "xrepo", run)
        );

        yield* TestClock.adjust("30 seconds");
        assert.match(
          yield* Deferred.await(reloaded.notified),
          new RegExp(`<intervened/filed> the directive for ${seal}`, "u")
        );
        assert.equal(sealJson(seal).autoReported, true);
        assert.match(
          readFileSync(path.join(state, seal, "report.md"), "utf-8"),
          /status: \*\*partial\*\*/u
        );
        yield* Scope.close(reloaded.scope, Exit.void);
      }).pipe(Effect.provide(TestClock.layer()))
    );
  }
);

test("re-check: the same Liaison session re-seals a reported review, Compliance resolves the fixed finding, and the Directive compares", async () => {
  const dir = repo();
  const { call } = await harness(dir);

  const contentResult71 = await call("directorate_seal", {
    target: { kind: "local" },
  });

  const first = sealOf(contentResult71.content);

  await call("directorate_diff", { seal: first });
  await call(
    "directorate_ledger_add",
    add(first),
    "directorate_auditor",
    "scout"
  );
  await call(
    "directorate_ledger_verdict",
    {
      evidence: ["src/a.ts:2"],
      id: "F1",
      rationale: "r",
      seal: first,
      verdict: "confirmed",
    },
    "directorate_compliance",
    "ref"
  );
  const contentResult72 = await call("directorate_report", { seal: first });
  const before = contentResult72.content;
  assert.match(before, /Division by zero/u);

  writeFileSync(
    path.join(dir, "src/a.ts"),
    "export const a = 2\nexport const div = (x: number, y: number) => (y ? x / y : 0)\n"
  );
  await assert.rejects(
    call("directorate_seal", { mode: "full", recheck: first }),
    /reuses the earlier review's target and mode/u
  );
  await assert.rejects(
    call("directorate_seal", { resume: first }),
    /pass recheck: "directorate-/u
  );
  const contentResult73 = await call("directorate_seal", { recheck: first });
  const sealed = contentResult73.content;
  assert.match(
    sealed,
    new RegExp(
      `Containment sealed \`directorate-[^\`]+\`, a re-check of \`${first}\``,
      "u"
    )
  );
  assert.match(sealed, /Changed since the earlier review: src\/a\.ts/u);
  assert.match(
    sealed,
    /Reopened for re-decision[^\n]*\n- F1 \(important, F1 in the earlier review\) Division by zero/u
  );
  const seal = sealOf(sealed);
  assert.notEqual(seal, first);
  assert.equal(sealJson(seal).recheckOf, first);

  const contentResult74 = await call("directorate_ledger_list", {
    brief: true,
    seal,
  });

  assert.match(
    contentResult74.content,
    new RegExp(`F1 \\[open\\].* · carried: confirmed as F1 in ${first}`, "u")
  );
  assert.ok(
    sealJson(seal).regions.some((r) => r.file === "src/b.ts" && r.ownerRead),
    "src/b.ts did not change, so it is not read again"
  );

  await assert.rejects(
    call("directorate_ledger_verdict", {
      evidence: ["src/a.ts:2"],
      id: "F1",
      rationale: "guarded",
      seal,
      verdict: "resolved",
    }),
    /route it to directorate_compliance/u
  );
  await call("directorate_diff", { seal });
  await call(
    "directorate_ledger_verdict",
    {
      evidence: ["src/a.ts:2"],
      id: "F1",
      rationale: "y is checked before dividing",
      seal,
      verdict: "resolved",
    },
    "directorate_compliance",
    "ref2"
  );
  const contentResult75 = await call("directorate_report", { seal });
  const md = contentResult75.content;
  assert.match(
    md,
    /<Approved\/Tolerated> — Prior Findings Resolved\*\* · status: \*\*complete\*\*/u
  );
  assert.match(md, new RegExp(`re-check of \`${first}\``, "u"));
  assert.match(
    md,
    /### Resolved Since `directorate-[^`]+`\n- Division by zero — was `src\/a\.ts:2` \(important, F1\); resolved by/u
  );
  const contentResult76 = await call("directorate_report", { seal: first });
  assert.equal(
    contentResult76.content,
    before,
    "the earlier Directive is unchanged"
  );

  // A bad re-check target fails before abandon files the session's active review.
  const contentResult77 = await call(
    "directorate_seal",
    { target: { kind: "local" } },
    "directorate_liaison",
    "lead9"
  );

  const active = sealOf(contentResult77.content);

  await assert.rejects(
    call(
      "directorate_seal",
      { abandon: true, recheck: active },
      "directorate_liaison",
      "lead9"
    ),
    /has not been reported/u
  );
  assert.equal(sealJson(active).reportedAt, undefined);
});
