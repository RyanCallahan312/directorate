// /directorate-ship recovery: what the next activation's ship does with the notices, turns, and seals it finds.
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { Deferred, Exit, Scope } from "effect";

import {
  harness,
  present,
  repo,
  sealOf,
  state,
  testWorld,
} from "../harness.ts";
import { runPromise } from "../logs.ts";
import {
  FIXED_SOURCE,
  LIAISON,
  patchShip,
  sealJson,
  shipAwaitingWorker,
  shipKey,
  shipState,
  shipWithDeliveredFix,
  shipWithOpenReview,
  virtual,
} from "../plugin-support.ts";

test(
  "stopping a ship does not turn its unreported review into a standalone review that recovery wakes",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load, sweep }) => {
      const dir = repo();
      const h = await load(dir, "ship-stopped");
      const { seal } = await shipWithOpenReview(h);
      h.projectOutcome("started", "reviewer");
      h.projectOutcome("succeeded", "reviewer");
      await h.ship("stop");
      assert.equal(testWorld().storage.has(shipKey(h.S("lead"))), false);

      await h.createSession("solo", LIAISON, "lead");

      const standalone = await h.call(
        "directorate_seal",
        { mode: "default", target: { kind: "local" } },
        LIAISON,
        "solo"
      );

      h.projectOutcome("started", "solo");
      h.projectOutcome("succeeded", "solo");

      const reloaded = await load(dir, "ship-stopped");
      await sweep();
      assert.deepEqual(
        reloaded.synthetics.map((sent) => sent.sessionID),
        [h.S("solo")]
      );
      assert.equal(sealJson(seal).recovery, undefined);
      assert.equal(
        sealJson(sealOf(standalone.content)).recovery?.admitted,
        true
      );
    })
);

test(
  "/directorate-ship still pauses after a reload when the notice it waits for is cancelled",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load }) => {
      const dir = repo();
      const h = await load(dir, "ship-notice-cancel");
      const lead = await shipAwaitingWorker(h);
      // The worker settled and its notice was queued: the reloaded ship's own reconciliation waits for that notice.
      h.projectOutcome("succeeded", "worker");
      const queued = await h.notice("worker");

      const reloaded = await load(dir, "ship-notice-cancel");
      await reloaded.bus.emit({
        data: { inboxID: queued.id, sessionID: lead },
        type: "session.inbox.cancelled",
      });
      assert.equal(shipState(lead).status, "paused");
      assert.match(String(shipState(lead).reason), /message was cancelled/u);
      assert.equal(reloaded.synthetics.length, 0);
    })
);

test(
  "/directorate-ship still pauses after a reload when the user interrupts the turn a subagent's notice woke",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load }) => {
      const dir = repo();
      const h = await load(dir, "ship-notice-stop");
      const lead = await shipAwaitingWorker(h);
      // The worker settled; its notice follows: the reloaded ship's own reconciliation waits for it.
      h.projectOutcome("succeeded", "worker");

      const reloaded = await load(dir, "ship-notice-stop");
      await reloaded.promote(await reloaded.notice("worker"));
      assert.deepEqual(shipState(lead).awaiting, {});
      await reloaded.bus.emit({
        created: reloaded.projectOutcome("interrupted"),
        data: { reason: "user", sessionID: lead },
        type: "session.execution.interrupted",
      });
      assert.equal(shipState(lead).status, "paused");
      assert.match(String(shipState(lead).reason), /Interrupted by the user/u);
      assert.equal(reloaded.synthetics.length, 0);
    })
);

test(
  "/directorate-ship recovery stops waiting for a notice that was never delivered",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load, sweep }) => {
      const dir = repo();
      const h = await load(dir, "ship-notice-lost");
      const lead = await shipAwaitingWorker(h);
      h.projectOutcome("started", "worker");

      const reloaded = await load(dir, "ship-notice-lost");
      await sweep();
      assert.equal(shipState(lead).status, "active", "the subagent runs");

      // It finished, and its notice was cancelled, while no instance was listening.
      reloaded.projectOutcome("succeeded", "worker");
      await sweep();
      assert.equal(shipState(lead).status, "active", "a notice may follow");
      await sweep();
      assert.equal(shipState(lead).status, "paused");
      assert.match(String(shipState(lead).reason), /was not delivered/u);
      assert.equal(reloaded.synthetics.length, 0);
    })
);

test(
  "/directorate-ship recovery keeps the review allowance it had before the reload",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load, sweep }) => {
      const dir = repo();
      const h = await load(dir, "ship-allowance");
      const lead = h.S("lead");
      const { seal } = await shipWithDeliveredFix(h);

      // Five earlier reviews in this run: the next would be the seventh.
      const earlier = ["a", "b", "c", "d", "e"].map(
        (n) => `directorate-20250101000000-00000${n}`
      );

      patchShip(lead, { chain: [...earlier, seal] });
      writeFileSync(path.join(dir, "src/a.ts"), FIXED_SOURCE);

      const reloaded = await load(dir, "ship-allowance");
      reloaded.projectOutcome("succeeded");
      await sweep();
      assert.equal(reloaded.synthetics.length, 0, "no further review");
      assert.equal(shipState(lead).status, "paused");
      assert.match(String(shipState(lead).reason), /reached 6 reviews/u);
      assert.equal(shipState(lead).reviewsAtResume, 0);
      assert.equal(shipState(lead).rounds, 1);
    })
);

test(
  "/directorate-ship recovery leaves a paused ship alone, without reading it, and pauses one whose session moved",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load, sweep }) => {
      const dir = repo();
      const h = await load(dir, "ship-reload-paused");
      const lead = h.S("lead");
      const moved = h.S("moved");
      await h.ship("");
      await h.deliver();
      await h.ship("pause");
      await h.ship("", "moved");
      await h.deliver("moved");

      const reloaded = await load(dir, "ship-reload-paused");
      reloaded.projectOutcome("succeeded");
      reloaded.projectOutcome("succeeded", "moved");
      testWorld().movedSessions.set(moved, `${dir}-elsewhere`);
      testWorld().storageReads.length = 0;
      await sweep();
      assert.match(String(shipState(lead).reason), /Paused by the user/u);
      assert.ok(!testWorld().storageReads.includes(shipKey(lead)));
      assert.equal(shipState(moved).status, "paused");
      assert.match(String(shipState(moved).reason), /moved to another/u);
      assert.equal(reloaded.synthetics.length, 0);
      assert.equal(reloaded.prompts.length, 0);
    })
);

test(
  "/directorate-ship recovery pauses once, with the reason, when its saved seal is gone",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load, sweep }) => {
      const dir = repo();
      const h = await load(dir, "ship-pruned");
      const lead = h.S("lead");
      const { seal } = await shipWithDeliveredFix(h);

      const reloaded = await load(dir, "ship-pruned");
      rmSync(path.join(state, seal), { recursive: true });
      reloaded.projectOutcome("succeeded");
      await sweep();
      assert.equal(shipState(lead).status, "paused");
      assert.match(String(shipState(lead).reason), /could not inspect/u);
      assert.equal(reloaded.synthetics.length, 0);
    })
);

test(
  "/directorate-ship recovery pauses, resumably, when a checkpoint hid a delivered continuation while the plugin was away",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load, sweep }) => {
      const dir = repo();
      const h = await load(dir, "ship-compacted");
      const lead = h.S("lead");
      await shipWithDeliveredFix(h);

      const reloaded = await load(dir, "ship-compacted");
      reloaded.compactHistory(lead, "Earlier work, summarized.");
      reloaded.projectOutcome("succeeded");
      await sweep();
      assert.equal(shipState(lead).status, "paused");
      assert.match(String(shipState(lead).reason), /checkpoint/u);
      assert.equal(reloaded.synthetics.length, 0);

      await reloaded.ship("resume");
      assert.equal(reloaded.prompts.length, 1);
    })
);

test(
  "/directorate-ship recovery that proves an attached prompt was delivered no longer asks for its attachments",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load, sweep }) => {
      const dir = repo();
      const h = await load(dir, "ship-attached");
      const lead = h.S("lead");
      await h.createSession("lead", "build");
      await h.ship("--scope local", "lead", "queue", [
        { uri: "file:///tmp/context.md" },
      ]);
      assert.equal(shipState(lead).needsAttachments, true);

      const reloaded = await load(dir, "ship-attached");
      await reloaded.projectLatest("lead", false).delivery;
      reloaded.projectOutcome("interrupted");
      await sweep();
      assert.equal(shipState(lead).status, "paused");
      assert.match(String(shipState(lead).reason), /interrupted/u);
      assert.equal(shipState(lead).needsAttachments, false);

      await reloaded.ship("resume");
      assert.equal(reloaded.prompts.length, 1);
    })
);

test(
  "/directorate-ship recovery does not take a turn that began in the millisecond the last one settled for a settled one",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load, sweep }) => {
      const dir = repo();
      const h = await load(dir, "ship-tie");
      const lead = h.S("lead");
      await shipWithDeliveredFix(h);
      writeFileSync(path.join(dir, "src/a.ts"), FIXED_SOURCE);

      const reloaded = await load(dir, "ship-tie");
      reloaded.projectOutcome("succeeded");
      // The host's times are whole milliseconds: this successor's start equals its predecessor's end.
      reloaded.projectOutcome("started");
      await sweep();
      assert.equal(reloaded.synthetics.length, 0);
      assert.equal(shipState(lead).status, "active");

      reloaded.projectOutcome("succeeded");
      await sweep();
      assert.equal(reloaded.synthetics.length, 1);
    })
);

test(
  "/directorate-ship recovery waits out a turn that began in the millisecond two others settled, and stops if it fails",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load, sweep }) => {
      const dir = repo();
      const h = await load(dir, "ship-stamps");
      const lead = h.S("lead");
      await shipWithDeliveredFix(h);
      writeFileSync(path.join(dir, "src/a.ts"), FIXED_SOURCE);

      const reloaded = await load(dir, "ship-stamps");
      reloaded.projectOutcome("succeeded");
      reloaded.projectOutcome("started");
      reloaded.projectOutcome("succeeded");
      // Stamped with this millisecond, the start looks older than the last end, which landed a millisecond past it.
      reloaded.projectOutcome("started");
      await sweep();
      assert.equal(reloaded.synthetics.length, 0);
      assert.equal(shipState(lead).status, "active");

      // The turn still executing after the fix's delivery fails: Ship stops instead of having moved on.
      reloaded.projectOutcome("failed");
      await sweep();
      assert.equal(reloaded.synthetics.length, 0);
      assert.equal(shipState(lead).status, "paused");
    })
);

test(
  "/directorate-ship recovery adopts a running ship a previous boot of this server left, whatever process it names, and drives it",
  { timeout: 20_000 },
  () =>
    virtual(async ({ load }) => {
      const dir = repo();
      const h = await load(dir, "ship-previous-boot");
      const lead = h.S("lead");
      await shipWithDeliveredFix(h);
      writeFileSync(path.join(dir, "src/a.ts"), FIXED_SOURCE);

      // One server holds the state root: a record naming another process, live or not, is a previous boot's.
      patchShip(lead, { pid: process.ppid });
      const adopted = await load(dir, "ship-previous-boot");
      await adopted.bus.emit({
        created: adopted.projectOutcome("succeeded"),
        data: { sessionID: lead },
        type: "session.execution.succeeded",
      });
      // The continuation posts its own inbox event. A FIFO marker waits for it without advancing the hook deadline.
      await runPromise(Deferred.await(adopted.notified));
      await adopted.bus.emit({ data: {}, type: "test.flush" });
      assert.equal(adopted.synthetics.length, 1);
      assert.equal(shipState(lead).pid, process.pid);
    })
);

test("/directorate-ship can forget only the exact pending ID after a missed cancellation", async () => {
  const dir = repo();
  const h = await harness(dir, "ship-forget");
  const lead = h.S("lead");
  await h.createSession("lead", "build");
  await h.ship("");
  const id = present(h.prompts.at(-1)?.id);
  await assert.rejects(h.ship("stop"), /cancel.*queued ship input/iu);
  await assert.rejects(h.ship("forget msg_wrong"), new RegExp(id, "u"));
  await runPromise(Scope.close(h.scope, Exit.void));

  // OpenCode cancelled the input while the plugin was unavailable, so no cancellation event is seen here.
  const restarted = await harness(dir, "ship-forget");
  await assert.rejects(restarted.ship("stop"), /does not cancel input/u);
  await restarted.ship(`forget ${id}`);
  assert.equal(testWorld().storage.has(shipKey(lead)), false);
  assert.deepEqual(restarted.interrupted, []);
  await restarted.ship("");
  assert.equal(shipState(lead).status, "waiting");
});

test("/directorate-ship can replace or stop a terminal ship after the session moves", async () => {
  const origin = repo();
  const original = await harness(origin, "ship-moved");
  const destination = repo();
  const lead = original.S("lead");
  await original.createSession("lead", "build");
  await original.ship("");
  await original.deliver();
  await original.move(destination);
  assert.equal(shipState(lead).status, "paused");
  await original.finish();
  assert.equal(original.synthetics.length, 0);
  await assert.rejects(original.ship("stop"), /current OpenCode location/u);

  const moved = await harness(destination, "ship-moved");
  await assert.rejects(moved.ship("resume"), /original OpenCode location/u);
  await moved.ship("new request");
  await moved.deliver();
  await moved.ship("pause");
  await moved.move(origin);
  await original.ship("stop");
  assert.equal(testWorld().storage.has(shipKey(lead)), false);
});

test("/directorate-ship serializes duplicate starts and requires explicit attachment retry", async () => {
  const h = await harness(repo());
  await h.createSession("lead", "build");
  await h.createSession("failed", "build");

  const starts = await Promise.allSettled([h.ship(""), h.ship("")]);
  assert.equal(starts.filter(({ status }) => status === "fulfilled").length, 1);
  assert.equal(starts.filter(({ status }) => status === "rejected").length, 1);
  assert.equal(h.prompts.length, 1);

  const files = [{ uri: "file:///tmp/context.md" }];
  h.rejectNextPrompt(new Error("host did not admit the prompt"));
  await assert.rejects(
    h.ship("--scope local", "failed", "steer", files),
    /host did not admit the prompt/u
  );
  await assert.rejects(
    h.ship("resume", "failed"),
    /attach|new ship|no paused/iu
  );
  assert.equal(h.prompts.length, 1);
  assert.equal(h.synthetics.length, 0);

  await h.ship("--scope local", "failed", "steer", files);
  assert.equal(shipState(h.S("failed")).status, "waiting");
  const retried = h.prompts.at(-1);
  assert.equal(retried?.sessionID, h.S("failed"));
  assert.deepEqual(retried?.files, files);
  assert.match(retried?.text ?? "", /pass scope: "local"/u);
});
