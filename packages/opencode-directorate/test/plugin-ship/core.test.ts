import { onTestFinished, spyOn, test } from "bun:test";
// /directorate-ship: starting, fixing, re-checking, and yielding to the user within one plugin activation.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";

import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { Deferred, Effect } from "effect";

import { Worktree } from "../../src/platform/worktree.ts";
import {
  harness,
  orTestEnd,
  present,
  repo,
  sealOf,
  testWorld,
} from "../harness.ts";
import { runPromise, testSignal } from "../logs.ts";
import {
  enqueueOrdinary,
  fileShipFinding,
  onVirtualTime,
  sealJson,
  shipKey,
  shipState,
} from "../plugin-support.ts";

test("/directorate-ship starts with defaults, forwards scoped requests and attachments, and rejects invalid starts", async () => {
  const h = await harness(repo());
  await h.createSession("lead", "build");
  await h.createSession("scoped", "build");
  await h.createSession("reviewer", "directorate_liaison", "lead");

  await assert.rejects(h.ship("--recheck", "scoped"), /--recheck/u);
  await assert.rejects(
    h.ship("--scope nonsense", "scoped"),
    /Use --scope branch/u
  );
  await assert.rejects(h.ship("", "reviewer"), /agent|role|liaison/u);
  assert.equal(h.prompts.length, 0);
  assert.equal(h.synthetics.length, 0);
  assert.equal(testWorld().storage.size, 0);

  await h.ship(" \n\t");
  const [bare] = h.prompts;
  assert.ok(bare);
  assert.match(
    bare.text,
    /configured defaults.*Do not ask about mode or panel/u
  );
  assert.match(bare.text, /dispatch directorate_liaison/iu);
  assert.doesNotMatch(bare.text, /<user_request>|use the question tool/u);
  assert.equal(bare.delivery, "queue");
  assert.equal(bare.sessionID, h.S("lead"));
  assert.equal(bare.metadata?.source, "directorate-ship");
  const started = shipState(h.S("lead"));
  assert.equal(started.status, "waiting");
  assert.equal(bare.metadata?.shipID, started.id);
  assert.ok(started.boot);
  await h.deliver();
  await assert.rejects(h.ship("another request"), /already|active/u);
  assert.equal(h.prompts.length, 1);
  assert.equal(h.synthetics.length, 0);

  const files = [{ uri: "file:///tmp/context.md" }];
  const request = "focus on tests for --recheck\nkeep public APIs unchanged";
  await h.ship(`--scope local ${request}`, "scoped", "steer", files);
  const [, scoped] = h.prompts;
  assert.ok(scoped);
  assert.equal(scoped.sessionID, h.S("scoped"));
  assert.equal(scoped.delivery, "steer");
  assert.equal(scoped.metadata?.source, "directorate-ship");
  assert.deepEqual(scoped.files, files);
  assert.ok(
    scoped.text.includes(`<user_request>\n${request}\n</user_request>`)
  );
  assert.match(scoped.text, /pass scope: "local"/u);
  assert.equal(shipState(h.S("scoped")).status, "waiting");
});

test("/directorate-ship ignores old and unrelated reviews and waits only for its own background Liaison", () =>
  onVirtualTime(async ({ adjust, load }) => {
    const dir = repo();
    const h = await load(dir);
    const liaison = "directorate_liaison";
    const lead = h.S("lead");
    await h.createSession("lead", "build");
    await h.createSession("earlier", liaison, "lead");
    await h.createSession("foreign", liaison, "lead");
    await h.createSession("manual", liaison, "lead");
    await h.createSession("grandchild", liaison, "foreign");
    await h.createSession("other-lead", "build");
    await h.createSession("other-reviewer", liaison, "other-lead");

    const cleanReview = async (session: string, directory = dir) => {
      const { content } = await h.call(
        "directorate_seal",
        { repo: directory, scope: "local" },
        liaison,
        session
      );

      const seal = sealOf(content);
      await h.call("directorate_diff", { seal }, liaison, session);

      const directive = await h.call(
        "directorate_report",
        { seal },
        liaison,
        session
      );

      assert.match(directive.content, /status: \*\*complete\*\*/u);

      return seal;
    };

    await cleanReview("earlier");
    await adjust("1 minute");
    await h.ship("--scope local");
    await h.deliver();
    await cleanReview("foreign", repo());
    await cleanReview("manual");
    await cleanReview("grandchild");
    await cleanReview("other-reviewer");
    await h.finish("other-lead");
    assert.equal(testWorld().storage.has(shipKey(h.S("other-lead"))), false);
    assert.equal(h.synthetics.length, 0);

    await h.createSession("reviewer", liaison, "lead");
    await h.finish("lead", [
      {
        agent: liaison,
        childSessionID: Session.ID.make(h.S("reviewer")),
        description: "Directory review",
        kind: "subagent",
        sessionID: Session.ID.make(lead),
      },
    ]);
    assert.equal(h.synthetics.length, 0);
    assert.equal(shipState(lead).status, "active");
    assert.equal(shipState(lead).rounds, 0);
    assert.deepEqual(shipState(lead).chain, []);

    const inboxID = SessionMessage.ID.create();
    await h.bus.emit({
      data: {
        inboxID,
        item: {
          delivery: "queue",
          payload: {
            metadata: { childID: h.S("reviewer"), source: "subagent" },
            text: "The Liaison finished without creating a seal.",
          },
          type: "synthetic",
        },
        sessionID: lead,
      },
      type: "session.inbox.enqueued",
    });
    await h.bus.emit({
      data: { inboxID, sessionID: lead },
      type: "session.inbox.delivered",
    });

    await h.finish("lead", [
      {
        agent: liaison,
        childSessionID: Session.ID.make(h.S("grandchild")),
        description: "Unrelated review",
        kind: "subagent",
        sessionID: Session.ID.make(h.S("foreign")),
      },
    ]);
    const paused = shipState(lead);
    assert.equal(paused.status, "paused");
    assert.deepEqual(paused.chain, []);
    assert.match(String(paused.reason), /no review seal was created/u);
    assert.equal(h.synthetics.length, 0);
    assert.equal(h.prompts.length, 1);
  }));

test("/directorate-ship fixes, pauses on no progress, and re-checks the exact seal to completion", async () => {
  const dir = repo();
  const h = await harness(dir);
  const liaison = "directorate_liaison";
  const lead = h.S("lead");
  await h.createSession("lead", "build");
  await h.ship("--scope local");
  await h.createSession("reviewer", liaison, "lead");
  await h.execution("started");

  const gate = h.bus.holdNext();
  const delivery = h.deliver();
  await gate.entered;

  const { review, seal, shipID, verdict } = await fileShipFinding(h)
    .then(async (finding) => {
      await h.idle();
      assert.equal(h.synthetics.length, 0, "idle alone cannot send a fix");

      return finding;
    })
    .finally(gate.release);

  await delivery;
  await h.execution("succeeded");
  await h.execution("succeeded");
  assert.equal(
    h.synthetics.length,
    1,
    "ordered delivery and success send one fix"
  );
  const fix = h.synthetics.at(-1);
  assert.ok(fix);
  assert.equal(fix.sessionID, lead);
  assert.ok(fix.description);
  assert.equal(fix.metadata?.source, "directorate-ship");
  assert.equal(fix.metadata?.shipID, shipID);
  assert.notEqual(fix.resume, false);
  assert.doesNotMatch(fix.text, /Fix all confirmed findings/u);
  const fixing = shipState(lead);
  assert.equal(fixing.status, "waiting");
  assert.deepEqual(fixing.chain, [seal]);
  assert.equal(fixing.rounds, 1);
  assert.equal(fixing.step, `fix:${seal}`);

  assert.match(
    (await h.deliver()) ?? "",
    /Fix all confirmed findings[\s\S]*Division by zero/u
  );
  const countBeforePause = h.synthetics.length;
  await h.finish();
  assert.equal(shipState(lead).status, "paused");
  await assert.rejects(h.ship("status"), {
    message: new RegExp(`paused[\\s\\S]*${seal}[\\s\\S]*progress`, "iu"),
  });
  await h.finish();
  assert.equal(h.synthetics.length, countBeforePause);
  assert.equal(h.prompts.length, 1);

  await h.ship("resume");
  assert.equal(h.prompts.length, 2);
  assert.match(h.prompts[1]?.text ?? "", /Fix all confirmed findings/u);
  await h.deliver();
  assert.equal(shipState(lead).status, "active");

  const stillUnguarded =
    "export const div = (x: number, y: number) => x / y + 1";

  writeFileSync(
    path.join(dir, "src/a.ts"),
    `export const a = 2\n${stillUnguarded}\n`
  );
  await h.finish();
  const recheck = h.synthetics.at(-1);
  assert.ok(recheck);
  assert.equal(recheck.metadata?.shipID, fix.metadata?.shipID);
  assert.ok(String(shipState(lead).step).startsWith(`recheck:${seal}`));

  const renderedRecheck = await h.deliver();
  assert.ok(renderedRecheck);
  assert.ok(renderedRecheck?.includes(`directorate_seal(recheck: "${seal}")`));
  assert.ok(renderedRecheck.includes(h.S("reviewer")));
  const checked = await review("directorate_seal", { recheck: seal });
  const second = sealOf(checked.content);
  assert.equal(sealJson(second).recheckOf, seal);
  await review("directorate_diff", { seal: second });
  await verdict(second, "confirmed", "adding one does not guard the division", {
    quote: stillUnguarded,
  });
  await review("directorate_report", { seal: second });
  await h.finish();
  assert.equal(shipState(lead).step, `fix:${second}`);
  assert.deepEqual(shipState(lead).chain, [seal, second]);
  assert.match(
    (await h.deliver()) ?? "",
    /Fix all confirmed findings[\s\S]*Division by zero/u
  );
  writeFileSync(
    path.join(dir, "src/a.ts"),
    "export const a = 2\nexport const div = (x: number, y: number) => (y ? x / y + 1 : 0)\n"
  );
  await h.deleteSession("reviewer");
  await h.finish();

  const checkAgain = await h.deliver();
  assert.ok(checkAgain?.includes(`directorate_seal(recheck: "${second}")`));
  assert.ok(!checkAgain?.includes(`recheck: "${seal}"`));
  await h.createSession("replacement", liaison, "lead");

  const checkedAgain = await review(
    "directorate_seal",
    { recheck: second },
    "replacement"
  );

  const third = sealOf(checkedAgain.content);
  assert.equal(sealJson(third).recheckOf, second);
  await review("directorate_diff", { seal: third }, "replacement");
  await verdict(third, "resolved", "y is checked before dividing");

  const final = await review(
    "directorate_report",
    { seal: third },
    "replacement"
  );

  assert.match(final.content, /Prior Findings Resolved/u);

  const countBeforeCompletion = h.synthetics.length;
  await h.finish();
  const saved = shipState(lead);
  assert.equal(saved.status, "complete");
  assert.deepEqual(saved.chain, [seal, second, third]);
  assert.match(String(saved.reason), /complete and current/u);
  await h.finish();
  assert.equal(h.synthetics.length, countBeforeCompletion);
  assert.equal(h.prompts.length, 2);
});

test("/directorate-ship controls and execution events affect only the owning session", async () => {
  const h = await harness(repo());
  const lead = h.S("lead");
  await h.createSession("lead", "build");
  await h.createSession("other", "build");
  await h.ship("");
  await h.ship("", "other");
  await h.deliver();
  await h.ship("pause");
  const paused = shipState(lead);
  assert.equal(paused.status, "paused");
  assert.match(String(paused.reason), /paused by the user/iu);
  assert.equal(h.synthetics.length, 0);
  assert.equal(shipState(h.S("other")).status, "waiting");
  assert.deepEqual(h.interrupted, []);

  await h.ship("resume");
  const resumed = shipState(lead);
  assert.equal(resumed.status, "waiting");
  assert.equal(resumed.id, paused.id);

  await h.bus.emit({
    data: { inboxID: SessionMessage.ID.make("msg_unrelated"), sessionID: lead },
    type: "session.inbox.delivered",
  });
  await h.bus.emit({
    data: { error: { message: "an earlier turn failed" }, sessionID: lead },
    type: "session.execution.failed",
  });
  await h.idle();
  const waiting = shipState(lead);
  assert.equal(waiting.status, "waiting");
  assert.deepEqual(waiting.inbox, resumed.inbox);
  assert.match(String(waiting.lastHostFailure), /an earlier turn failed/u);

  await h.deliver();
  await h.bus.emit({
    created: 0,
    data: { reason: "user", sessionID: lead },
    type: "session.execution.interrupted",
  });
  assert.equal(
    shipState(lead).status,
    "active",
    "ignores stale execution results"
  );

  await h.bus.emit({
    data: { reason: "shutdown", sessionID: lead },
    type: "session.execution.interrupted",
  });
  assert.equal(
    shipState(lead).status,
    "active",
    "shutdown leaves Ship recoverable"
  );
  await h.bus.emit({
    data: { reason: "user", sessionID: lead },
    type: "session.execution.interrupted",
  });
  assert.equal(shipState(lead).status, "paused");
  assert.match(String(shipState(lead).reason), /interrupted|shutdown/iu);

  await h.ship("resume");
  await h.deliver();
  await h.bus.emit({
    data: { error: { message: "provider failed" }, sessionID: lead },
    type: "session.execution.failed",
  });
  assert.equal(shipState(lead).status, "paused");
  assert.match(String(shipState(lead).reason), /provider failed/u);
  assert.equal(h.synthetics.length, 0);
  await h.ship("stop");
  assert.equal(testWorld().storage.has(shipKey(lead)), false);
  await h.idle();
  assert.equal(h.synthetics.length, 0);

  assert.equal(shipState(h.S("other")).status, "waiting");
  await h.deleteSession("other");
  assert.equal(testWorld().storage.has(shipKey(h.S("other"))), false);
});

test("/directorate-ship reports host errors before promotion without attributing them to Ship", async () => {
  const h = await harness(repo());
  const lead = h.S("lead");
  await h.createSession("lead", "build");
  const older = await enqueueOrdinary(h, "queue");
  await h.ship("");
  const promptID = present(h.prompts.at(-1)?.id);

  const fail = (message: string) =>
    h.bus.emit({
      data: { error: { message }, sessionID: lead },
      type: "session.execution.failed",
    });

  await fail("fresh execution failed before promotion");
  await assert.rejects(h.ship("status"), {
    message: new RegExp(
      `waiting[\\s\\S]*fresh execution failed[\\s\\S]*${promptID}`,
      "u"
    ),
  });
  await older();
  await fail("older FIFO input failed");
  assert.equal(shipState(lead).status, "waiting");
  assert.match(
    String(shipState(lead).lastHostFailure),
    /older FIFO input failed/u
  );
  assert.equal(h.synthetics.length, 0);
  await h.deliver();
  assert.equal(shipState(lead).status, "active");
  assert.equal(shipState(lead).lastHostFailure, undefined);
  await h.finish();
  assert.match(String(shipState(lead).reason), /no review seal was created/u);
});

test("/directorate-ship yields to ordinary user prompts delivered in the same busy period", async () => {
  const h = await harness(repo());
  const lead = h.S("lead");
  await h.createSession("lead", "build");
  await h.ship("--scope local");
  await h.deliver();
  await h.createSession("reviewer", "directorate_liaison", "lead");
  await fileShipFinding(h);

  const user = await enqueueOrdinary(h, "queue");
  await h.idle();
  await user();
  const paused = shipState(lead);
  assert.equal(paused.status, "paused");
  assert.match(String(paused.reason), /ordinary user prompt.*yielded control/u);

  await h.bus.emit({
    data: { error: { message: "unrelated user work failed" }, sessionID: lead },
    type: "session.execution.failed",
  });
  await h.finish();
  assert.deepEqual(shipState(lead), paused);
  assert.equal(h.synthetics.length, 0);
  await h.ship("resume");
  assert.match(h.prompts.at(-1)?.text ?? "", /Fix all confirmed findings/u);
});

test("/directorate-ship does not dispatch a fix if user input is projected during fingerprinting", async () => {
  const h = await harness(repo());
  const lead = h.S("lead");
  await h.createSession("lead", "build");
  await h.ship("--scope local");
  await h.deliver();
  await h.createSession("reviewer", "directorate_liaison", "lead");
  await fileShipFinding(h);

  const entered = Deferred.makeUnsafe<true>();
  const release = Deferred.makeUnsafe<true>();
  const use = Worktree.use.bind(Worktree);

  const gated: typeof Worktree.use = (body) =>
    use((worktree) =>
      body({
        ...worktree,
        fingerprint: (...args) =>
          Deferred.succeed(entered, true).pipe(
            Effect.andThen(orTestEnd(Deferred.await(release))),
            Effect.andThen(worktree.fingerprint(...args))
          ),
      })
    );

  const spy = spyOn(Worktree, "use").mockImplementation(gated);
  onTestFinished(() => spy.mockRestore());

  const success = h.execution("succeeded");
  await Promise.race([
    runPromise(Deferred.await(entered), { signal: testSignal() }),
    success.then(() => assert.fail("Execution finished before fingerprinting")),
  ]);

  const delivered = h.projectOrdinary(
    "Stop editing; I will take it from here."
  );

  await runPromise(Deferred.succeed(release, true));
  await Promise.all([success, delivered]);

  assert.equal(h.synthetics.length, 0);
  assert.equal(shipState(lead).status, "paused");
  assert.match(
    String(shipState(lead).reason),
    /ordinary user prompt.*yielded control/u
  );
});

test("/directorate-ship ignores speculative compaction while a promoted marker is still visible", async () => {
  const h = await harness(repo());
  const lead = h.S("lead");
  await h.createSession("lead", "build");
  await h.ship("--scope local");
  await h.deliver();
  await h.createSession("reviewer", "directorate_liaison", "lead");
  await fileShipFinding(h);
  await h.finish();

  const marker = present(h.synthetics.at(-1));
  const gate = h.bus.holdNext();
  const { delivery, id } = h.projectLatest();
  await gate.entered;

  try {
    const compacting = await h.modelContext(lead, "compaction");
    assert.deepEqual(compacting.find((message) => message.id === id)?.content, [
      { text: marker.text, type: "text" },
    ]);
    assert.equal(shipState(lead).status, "waiting");
    const primary = await h.modelContext(lead);
    assert.match(JSON.stringify(primary), /Fix all confirmed findings/u);
  } finally {
    gate.release();
    await delivery;
  }
});

test("/directorate-ship recognizes an installed text checkpoint without a compaction hook and can resume", async () => {
  const h = await harness(repo());
  const lead = h.S("lead");
  await h.createSession("lead", "build");
  await h.ship("--scope local");
  await h.deliver();
  await h.createSession("reviewer", "directorate_liaison", "lead");
  await fileShipFinding(h);
  await h.finish();

  const marker = present(h.synthetics.at(-1));
  const beforePromotion = await h.modelContext(lead);
  assert.doesNotMatch(
    JSON.stringify(beforePromotion),
    /Fix all confirmed findings/u
  );
  assert.equal(shipState(lead).status, "waiting");

  const { delivery, id } = h.projectLatest();
  assert.equal(marker.id, id);
  await delivery;
  assert.equal(shipState(lead).status, "active");

  h.compactHistory(lead, `Text-only recent history:\n${marker.text}`);
  const primary = await h.modelContext(lead);
  assert.match(JSON.stringify(primary), /conversation-checkpoint/u);
  assert.ok(primary.every((message) => message.id !== id));
  assert.doesNotMatch(JSON.stringify(primary), /Fix all confirmed findings/u);
  assert.equal(shipState(lead).status, "paused");
  assert.equal(shipState(lead).inbox, undefined);
  await assert.rejects(
    h.ship("status"),
    /installed a checkpoint[\s\S]*directorate-ship resume/u
  );

  await h.ship("resume");
  assert.match(present(h.prompts.at(-1)).text, /Fix all confirmed findings/u);
});

test("/directorate-ship pauses on a late marker delivery after the primary request sees a checkpoint", async () => {
  const h = await harness(repo());
  const lead = h.S("lead");
  await h.createSession("lead", "build");
  await h.ship("--scope local");
  await h.deliver();
  await h.createSession("reviewer", "directorate_liaison", "lead");
  await fileShipFinding(h);
  await h.finish();

  const marker = present(h.synthetics.at(-1));
  const gate = h.bus.holdNext();
  const { delivery, id } = h.projectLatest();
  await gate.entered;

  try {
    assert.equal(id, marker.id);
    h.compactHistory(lead, `Text-only recent history:\n${marker.text}`);

    const primary = await h.modelContext(lead);
    assert.match(JSON.stringify(primary), /conversation-checkpoint/u);
    assert.ok(primary.every((message) => message.id !== id));
    assert.doesNotMatch(JSON.stringify(primary), /Fix all confirmed findings/u);
    assert.equal(shipState(lead).status, "waiting");
    assert.deepEqual(shipState(lead).inbox, { continuation: true, id });
  } finally {
    gate.release();
    await delivery;
  }

  const paused = shipState(lead);
  assert.equal(paused.status, "paused");
  assert.equal(paused.inbox, undefined);
  assert.match(String(paused.reason), /installed a checkpoint/u);
  assert.equal(h.synthetics.length, 1);

  await h.ship("resume");
  assert.match(present(h.prompts.at(-1)).text, /Fix all confirmed findings/u);
});

test("/directorate-ship leaves the admitted marker inert if the primary request already contains ordinary user input", async () => {
  const h = await harness(repo());
  const lead = h.S("lead");
  await h.createSession("lead", "build");
  await h.ship("--scope local");
  await h.deliver();
  await h.createSession("reviewer", "directorate_liaison", "lead");
  await fileShipFinding(h);
  await h.finish();

  const marker = present(h.synthetics.at(-1));
  const gate = h.bus.holdNext();
  const { delivery, id } = h.projectLatest();
  await gate.entered;

  const userDelivery = h.projectOrdinary(
    "Please stop editing; I will take over."
  );

  try {
    assert.equal(shipState(lead).status, "waiting");
    const primary = await h.modelContext(lead);
    assert.match(JSON.stringify(primary), /Please stop editing/u);
    assert.deepEqual(primary.find((message) => message.id === id)?.content, [
      { text: marker.text, type: "text" },
    ]);
    assert.doesNotMatch(JSON.stringify(primary), /Fix all confirmed findings/u);
    assert.equal(shipState(lead).status, "paused");
    assert.match(
      String(shipState(lead).reason),
      /ordinary user prompt.*yielded control/u
    );
  } finally {
    gate.release();
    await Promise.all([delivery, userDelivery]);
  }
});
