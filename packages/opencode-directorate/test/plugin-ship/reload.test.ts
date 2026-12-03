// /directorate-ship across a reload: what a ship's queued or delivered continuation becomes in the next activation.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { SessionMessage } from "@opencode/schema/session-message";
import { Exit, Scope } from "effect";

import { harness, repo, testWorld } from "../harness.ts";
import { runPromise } from "../logs.ts";
import {
  FIXED_SOURCE,
  fileShipFinding,
  patchShip,
  sealJson,
  shipKey,
  shipState,
  shipWithDeliveredFix,
  shipWithOpenReview,
  shipWithQueuedFix,
  virtual,
} from "../plugin-support.ts";

test("/directorate-ship ignores successor idle after failure and requires cancellation of a queued fix", async () => {
  const dir = repo();
  const h = await harness(dir, "ship-failed-fix");
  const lead = h.S("lead");
  await h.createSession("lead", "build");
  await h.ship("--scope local");
  await h.execution("started");
  await h.deliver();
  await h.createSession("reviewer", "directorate_liaison", "lead");
  await fileShipFinding(h);

  const gate = h.bus.holdNext();

  const failure = h.bus.emit({
    data: { error: { message: "review turn failed" }, sessionID: lead },
    type: "session.execution.failed",
  });

  await gate.entered;
  h.bus.post({ data: { sessionID: lead }, type: "session.execution.started" });
  await h.idle().finally(gate.release);
  await failure;
  assert.equal(h.synthetics.length, 0);
  assert.equal(shipState(lead).status, "paused");
  assert.match(String(shipState(lead).reason), /review turn failed/u);

  // Resume queues a real fix behind existing work; stopping cannot retract the host's inbox item.
  await h.ship("resume");
  const queuedFix = h.prompts.at(-1);
  assert.ok(queuedFix?.id);
  assert.match(queuedFix.text, /Fix all confirmed findings/u);
  assert.equal(queuedFix.delivery, "queue");

  const cancelRequired = {
    message: new RegExp(`cancel[\\s\\S]*${queuedFix.id}`, "iu"),
  };

  await assert.rejects(h.ship("pause"), cancelRequired);
  await assert.rejects(h.ship("stop"), cancelRequired);

  await runPromise(Scope.close(h.scope, Exit.void));
  const reloaded = await harness(dir, "ship-failed-fix");
  await assert.rejects(reloaded.ship("stop"), cancelRequired);
  await reloaded.bus.emit({
    data: { inboxID: SessionMessage.ID.make("msg_unrelated"), sessionID: lead },
    type: "session.inbox.cancelled",
  });
  await assert.rejects(reloaded.ship("stop"), cancelRequired);
  await reloaded.bus.emit({
    data: { inboxID: queuedFix.id, sessionID: lead },
    type: "session.inbox.cancelled",
  });
  await reloaded.ship("stop");
  assert.equal(testWorld().storage.has(shipKey(lead)), false);
  await reloaded.finish();
  assert.equal(reloaded.prompts.length, 0);
  assert.equal(reloaded.synthetics.length, 0);
});

test(
  "/directorate-ship recovers a delivered fix and re-checks after missing its completion during reload",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load, sweep }) => {
      const dir = repo();
      const h = await load(dir, "ship-reload");
      const lead = h.S("lead");
      const { seal } = await shipWithQueuedFix(h);
      const marker = h.projectLatest();
      await marker.delivery;
      assert.equal(shipState(lead).rounds, 1);

      const reloaded = await load(dir, "ship-reload");
      const context = await reloaded.modelContext(lead);
      assert.match(
        JSON.stringify(context.find(({ id }) => id === marker.id)?.content),
        /Fix all confirmed findings/u
      );

      writeFileSync(path.join(dir, "src/a.ts"), FIXED_SOURCE);
      reloaded.projectOutcome("succeeded");
      const missed = await load(dir, "ship-reload");
      await sweep();
      assert.equal(missed.synthetics.length, 1);
      const recheck = await missed.deliver();
      assert.ok(recheck?.includes(`directorate_seal(recheck: "${seal}")`));
      assert.equal(shipState(lead).rounds, 2);
    })
);

test(
  "/directorate-ship leaves a still-queued continuation alone across a reload and renders its saved plan once delivered",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load, sweep }) => {
      const dir = repo();
      const h = await load(dir, "ship-queued");
      const lead = h.S("lead");
      await shipWithQueuedFix(h);
      const queued = shipState(lead).inbox;

      const reloaded = await load(dir, "ship-queued");
      await sweep();
      assert.equal(reloaded.synthetics.length, 0, "not sent a second time");
      assert.equal(shipState(lead).status, "waiting");
      assert.deepEqual(shipState(lead).inbox, queued);

      assert.match(
        (await reloaded.deliver()) ?? "",
        /Fix all confirmed findings/u
      );
      writeFileSync(path.join(dir, "src/a.ts"), FIXED_SOURCE);
      await reloaded.finish();
      assert.equal(reloaded.synthetics.length, 1, "exactly one next step");
      assert.equal(shipState(lead).rounds, 2);
      assert.match(String(shipState(lead).step), /^recheck:/u);
    })
);

test(
  "/directorate-ship does not show a fix queued before a reload once the tree has changed, and reassesses instead",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load }) => {
      const dir = repo();
      const h = await load(dir, "ship-stale");
      const lead = h.S("lead");
      const { seal } = await shipWithQueuedFix(h);

      const reloaded = await load(dir, "ship-stale");
      writeFileSync(path.join(dir, "src/a.ts"), FIXED_SOURCE);
      assert.doesNotMatch(
        (await reloaded.deliver()) ?? "",
        /Fix all confirmed findings/u
      );
      assert.equal(shipState(lead).plan, undefined);

      await reloaded.finish();
      assert.equal(reloaded.synthetics.length, 1);
      const recheck = await reloaded.deliver();
      assert.ok(recheck?.includes(`directorate_seal(recheck: "${seal}")`));
    })
);

test(
  "/directorate-ship does not requeue a possibly cancelled fix after a crash",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load, sweep }) => {
      const dir = repo();
      const h = await load(dir, "ship-intent");
      const lead = h.S("lead");
      await shipWithQueuedFix(h);
      const id = h.synthetics[0]?.id;
      // The host enqueued the item but Ship did not save the acknowledgment. The user cancelled it while Ship was away.
      patchShip(lead, { admitting: true });
      testWorld().inbox.items.splice(
        testWorld().inbox.items.findIndex((item) => item.id === id),
        1
      );
      const reloaded = await load(dir, "ship-intent");
      await sweep();
      assert.equal(
        reloaded.synthetics.length,
        0,
        "an admission a prior boot left uncertain, which the history does not show, is never sent again"
      );
      assert.equal(shipState(lead).status, "paused");
      assert.deepEqual(shipState(lead).inbox, { continuation: true, id });
      assert.match(String(shipState(lead).reason), /could not confirm/iu);

      await sweep();
      assert.equal(reloaded.synthetics.length, 0);
    })
);

test(
  "/directorate-ship does not re-submit an unadmitted continuation after the user took over",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load, sweep }) => {
      const dir = repo();
      const h = await load(dir, "ship-intent-handoff");
      const lead = h.S("lead");
      await shipWithQueuedFix(h);
      const id = h.synthetics[0]?.id;
      patchShip(lead, { admitting: true });
      testWorld().inbox.items.splice(
        testWorld().inbox.items.findIndex((item) => item.id === id),
        1
      );

      const reloaded = await load(dir, "ship-intent-handoff");
      await reloaded.projectOrdinary("Work on something else", false);
      reloaded.projectOutcome("succeeded");
      await sweep();
      assert.equal(reloaded.synthetics.length, 0);
      assert.equal(shipState(lead).status, "paused");
      assert.match(String(shipState(lead).reason), /ordinary user prompt/u);
      assert.equal(shipState(lead).inbox, undefined);
    })
);

test(
  "/directorate-ship recovery yields to a user prompt delivered while the plugin was away",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load, sweep }) => {
      const dir = repo();
      const h = await load(dir, "ship-away-user");
      const lead = h.S("lead");
      await shipWithDeliveredFix(h);
      writeFileSync(path.join(dir, "src/a.ts"), FIXED_SOURCE);

      const reloaded = await load(dir, "ship-away-user");
      await reloaded.projectOrdinary("Work on something else", false);
      reloaded.projectOutcome("succeeded");
      await sweep();
      assert.equal(reloaded.synthetics.length, 0);
      assert.equal(shipState(lead).status, "paused");
      assert.match(String(shipState(lead).reason), /ordinary user prompt/u);
    })
);

test(
  "/directorate-ship recovery pauses for an interruption it never saw, even one a later successful turn followed",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load, sweep }) => {
      const dir = repo();
      const h = await load(dir, "ship-away-stop");
      const lead = h.S("lead");
      await shipWithDeliveredFix(h);
      writeFileSync(path.join(dir, "src/a.ts"), FIXED_SOURCE);

      const reloaded = await load(dir, "ship-away-stop");
      reloaded.projectOutcome("interrupted");
      // A background notice then woke the session, and that turn succeeded: the host's last outcome is a success.
      reloaded.projectOutcome("succeeded");
      await sweep();
      assert.equal(reloaded.synthetics.length, 0);
      assert.equal(shipState(lead).status, "paused");
      assert.match(String(shipState(lead).reason), /interrupted/u);

      await sweep();
      assert.equal(reloaded.synthetics.length, 0, "a paused ship stays put");
    })
);

test(
  "/directorate-ship recovery waits for a running Liaison and pauses for one the user interrupted",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load, sweep }) => {
      const dir = repo();
      const h = await load(dir, "ship-away-LIAISON");
      const lead = h.S("lead");
      await shipWithOpenReview(h);
      h.projectOutcome("started", "reviewer");

      const reloaded = await load(dir, "ship-away-LIAISON");
      reloaded.projectOutcome("succeeded");
      await sweep();
      assert.equal(reloaded.synthetics.length, 0);
      assert.equal(shipState(lead).status, "active");

      reloaded.projectOutcome("interrupted", "reviewer");
      // A later success must not hide the missed interruption.
      reloaded.projectOutcome("started", "reviewer");
      reloaded.projectOutcome("succeeded", "reviewer");
      await sweep();
      assert.equal(reloaded.synthetics.length, 0);
      assert.equal(shipState(lead).status, "paused");
      assert.match(String(shipState(lead).reason), /Liaison was interrupted/u);
    })
);

test(
  "/directorate-ship alone continues its own unreported review after a reload",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load, sweep }) => {
      const dir = repo();
      const h = await load(dir, "ship-owned");
      const lead = h.S("lead");
      const { seal, shipID } = await shipWithOpenReview(h);
      assert.equal(sealJson(seal).ship, shipID);
      h.projectOutcome("started", "reviewer");
      h.projectOutcome("succeeded", "reviewer");

      const reloaded = await load(dir, "ship-owned");
      reloaded.projectOutcome("succeeded");
      await sweep();
      assert.deepEqual(
        reloaded.synthetics.map((sent) => sent.sessionID),
        [lead],
        "the ship's step, and no standalone wake of its Liaison"
      );
      assert.equal(shipState(lead).step, `resume:${seal}`);
      assert.equal(sealJson(seal).recovery, undefined);
      assert.equal(sealJson(seal).ship, shipID);
    })
);

test(
  "/directorate-ship recovery pauses instead of replacing a Liaison whose session is gone",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load, sweep }) => {
      const dir = repo();
      const h = await load(dir, "ship-LIAISON-gone");
      const lead = h.S("lead");
      const { seal } = await shipWithOpenReview(h);
      const { deadline } = sealJson(seal);

      const reloaded = await load(dir, "ship-LIAISON-gone");
      await reloaded.deleteSession("reviewer");
      reloaded.projectOutcome("succeeded");
      await sweep();
      assert.equal(reloaded.synthetics.length, 0, "no automatic takeover");
      assert.equal(shipState(lead).status, "paused");
      assert.match(String(shipState(lead).reason), /no longer available/u);
      assert.deepEqual(sealJson(seal).deadline, deadline);
    })
);
