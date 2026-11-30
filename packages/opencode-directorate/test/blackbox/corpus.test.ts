import assert from "node:assert/strict";
import { test } from "node:test";

import { ciScripts, filingReplayScript, generateCorpus } from "./corpus.ts";
import type { RunRequest, Script } from "./script.ts";
import { decodeRunRequest, hashScript } from "./script.ts";

const seed = 20_261_127;

const request = (script: Script, seq: number): RunRequest => ({
  op: "run",
  script,
  scriptHash: hashScript(script),
  seq,
});

test("an oracle batch always starts with the fixed witness and can replay its seed", () => {
  assert.equal(ciScripts[0], filingReplayScript);
  assert.deepEqual(generateCorpus(seed, 1), [filingReplayScript]);
  assert.deepEqual(generateCorpus(seed, 32), generateCorpus(seed, 32));
  assert.notDeepEqual(generateCorpus(seed, 32), generateCorpus(seed + 1, 32));
  assert.throws(() => generateCorpus(seed, 0), RangeError);
  assert.throws(() => generateCorpus(seed, 2001), RangeError);
});

test("2,000 distinct decoded scripts do not depend on clock padding or barrier placement for uniqueness", () => {
  const scripts = generateCorpus(seed, 2000);
  const hashes = new Set<string>();
  const withoutClockOrBarriers = new Set<string>();

  for (const [seq, script] of scripts.entries()) {
    const run = request(script, seq);
    const line = JSON.stringify(run);

    assert.deepEqual(decodeRunRequest(JSON.parse(line)), run);
    hashes.add(run.scriptHash);
    withoutClockOrBarriers.add(
      hashScript({
        steps: script.steps.filter(
          (s) => s.op !== "advance" && s.op !== "barrier"
        ),
      })
    );
  }

  assert.equal(hashes.size, 2000);
  assert.equal(withoutClockOrBarriers.size, 2000);
});

test("generated dispatches correlate launch, child, inbox and completion in producer order", () => {
  let dispatches = 0;

  for (const { steps } of generateCorpus(seed, 2000)) {
    const launchAt = steps.findIndex(
      (s) => s.op === "hook" && s.name === "tool.execute.before"
    );

    const launch = steps[launchAt];

    if (launch?.op !== "hook") {
      continue;
    }

    dispatches += 1;

    const [created, returned, boundary, enqueued, settled, ...ordinary] =
      steps.slice(launchAt + 1);

    assert.equal(created?.op, "sessionCreate");
    assert.equal(created.parent, launch.session);
    assert.equal(created.titleFromCall, launch.payload["id"]);
    assert.equal(returned?.op, "hook");
    assert.equal(returned.name, "tool.execute.after");
    assert.equal(returned.payload["id"], launch.payload["id"]);
    assert.equal(boundary?.op, "barrier");
    assert.equal(enqueued?.op, "inboxEnqueue");
    assert.equal(enqueued.session, created.session);
    assert.equal(settled?.op, "inboxSettle");
    assert.equal(settled.session, created.session);
    assert.equal(settled.message, enqueued.message);

    if (settled.action === "cancel") {
      const [replacement, delivery] = ordinary;

      assert.equal(replacement?.op, "inboxEnqueue");
      assert.equal(delivery?.op, "inboxSettle");
      assert.equal(delivery.action, "deliver");
      assert.equal(delivery.message, replacement.message);
      assert.equal(delivery.session, created.session);
    }

    const [started, first, repeat] = ordinary.filter(
      (s) => s.op === "execution"
    );

    assert.equal(started?.op, "execution");
    assert.equal(started.outcome, "started");
    assert.equal(started.session, created.session);

    assert.ok(first && first.outcome !== "started");
    assert.equal(first.session, created.session);
    assert.notEqual(first.notification, "repeat");

    if (repeat) {
      assert.deepEqual(repeat, { ...first, notification: "repeat" });
    }
  }

  assert.ok(dispatches >= 1900);
});

test("the CI hold is armed before the matching submission and released before join and barrier", () => {
  const [, held] = ciScripts;

  assert.ok(held);

  const [hold, submit, entered, release, join, boundary] = held.steps.slice(
    3,
    9
  );

  assert.equal(hold?.op, "hold");
  assert.equal(hold.point.kind, "admission");
  assert.equal(submit?.op, "command");
  assert.equal(submit.name, "directorate-ship");
  assert.equal(submit.session, hold.point.session);
  assert.deepEqual(entered, { op: "entered", slot: hold.slot });
  assert.deepEqual(release, { op: "release", slot: hold.slot });
  assert.deepEqual(join, { op: "join", task: submit.task });
  assert.equal(boundary?.op, "barrier");
});

test("JSONL request decoding rejects incorrect hashes, unknown steps, and non-canonical edit paths", () => {
  const run = request({ steps: [{ op: "barrier" }] }, 0);

  assert.throws(
    () => decodeRunRequest({ ...run, scriptHash: "0".repeat(64) }),
    /Script hash mismatch/u
  );
  assert.throws(() =>
    decodeRunRequest({ ...run, script: { steps: [{ op: "noop" }] } })
  );
  assert.throws(() =>
    decodeRunRequest({
      ...run,
      script: { steps: [{ op: "edit", path: "../seal.json", text: "" }] },
    })
  );
});
