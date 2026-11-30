import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { Arbitrary, Effect } from "effect";

import {
  ciScripts,
  competingReloadScripts,
  filingReplayScript,
  generateCorpus,
  sensitivityCount,
  sensitivitySeed,
} from "./corpus.ts";
import { MAX_AFTER, scenarios } from "./dispatch-scenarios.ts";
import type { RunRequest, Script } from "./script.ts";
import { decodeRunRequest, hashScript } from "./script.ts";
import { expand, shipTurns } from "./ship-turns.ts";

const seed = 20_261_127;

const request = (script: Script, seq: number): RunRequest => ({
  op: "run",
  script,
  scriptHash: hashScript(script),
  seq,
});

const hashProperty = <A, B>(
  arbitrary: Arbitrary.Arbitrary<A>,
  options: Arbitrary.CheckOptions,
  project: (input: A) => B
) => {
  const hash = createHash("sha256");
  let calls = 0;

  const result = Effect.runSync(
    Arbitrary.checkEffect(
      arbitrary,
      (input) => {
        calls += 1;
        hash.update(JSON.stringify(project(input))).update("\n");

        return true;
      },
      options
    )
  );

  return { calls, digest: hash.digest("hex"), status: result._tag };
};

test("shared generators preserve original property input order and expanded Ship recipes", () => {
  // Captured from the two property files at 8b80efd through Arbitrary.checkEffect.
  const originals = [
    [
      "40735a11b786b2555a11dad66ba7044edf39206d8b716a9141a737e78b93c347",
      "ec7d6457ae2fc4b31c1f7874bcff3539aea72091866173bef0092eba1d03c290",
    ],
    [
      "c15895988ba2a165979cda7bf642b647fac0cd3853d2187c18db95cef1975448",
      "9de60af1c14305849b4a8a88b0a85cfa3eaf362014af3db0b68c9d1b5c74ff4f",
    ],
  ] as const;

  for (const [offset, [dispatch, ship]] of originals.entries()) {
    assert.deepEqual(
      hashProperty(
        scenarios,
        { runs: 600, seed: seed + offset, size: MAX_AFTER },
        (input) => input
      ),
      { calls: 600, digest: dispatch, status: "Passed" }
    );
    assert.deepEqual(
      hashProperty(shipTurns, { runs: 40, seed: seed + offset }, (input) => [
        input,
        input.flatMap(expand),
      ]),
      { calls: 40, digest: ship, status: "Passed" }
    );
  }
});

test("an oracle batch always starts with the fixed witness and can replay its seed", () => {
  assert.equal(ciScripts[0], filingReplayScript);
  assert.deepEqual(generateCorpus(seed, 1), [filingReplayScript]);
  assert.deepEqual(generateCorpus(seed, 32), generateCorpus(seed, 32));
  assert.notDeepEqual(generateCorpus(seed, 32), generateCorpus(seed + 1, 32));
  assert.throws(() => generateCorpus(seed, 0), RangeError);
  assert.throws(() => generateCorpus(seed, 2001), RangeError);
});

test("the sensitivity seed keeps every fixed probe followed by five generated Dispatch/Ship schedules", () => {
  const scripts = generateCorpus(sensitivitySeed, sensitivityCount);
  const fixedCount = sensitivityCount - 5;
  const fixed = scripts.slice(0, fixedCount);
  const generated = scripts.slice(fixedCount);

  assert.deepEqual(fixed, generateCorpus(sensitivitySeed + 1, fixedCount));
  assert.ok(competingReloadScripts.every((script) => fixed.includes(script)));
  assert.equal(generated.length, 5);
  assert.notDeepEqual(
    generated,
    generateCorpus(sensitivitySeed + 1, sensitivityCount).slice(fixedCount)
  );

  for (const { steps } of generated) {
    const launch = steps.findIndex(
      (step) => step.op === "hook" && step.name === "tool.execute.before"
    );

    const ship = steps.findIndex(
      (step) => step.op === "command" && step.name === "directorate-ship"
    );

    assert.ok(ship !== -1 && launch > ship);
    assert.ok(
      steps
        .slice(ship + 1, launch)
        .some((step) => step.op === "execution" && step.outcome !== "started")
    );
    assert.ok(
      steps
        .slice(launch + 1)
        .some(
          (step) => step.op === "hook" && step.name === "tool.execute.after"
        )
    );
    assert.ok(
      steps.slice(launch + 1).some((step) => step.op === "inboxSettle")
    );
  }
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
  const dispatchEndings = new Set<string>();
  const shipSchedules = new Set<string>();

  const scripts = generateCorpus(seed, 2000);
  assert.ok(competingReloadScripts.every((script) => scripts.includes(script)));

  for (const { steps } of scripts.filter(
    (script) => !competingReloadScripts.includes(script)
  )) {
    const launchAt = steps.findIndex(
      (s) => s.op === "hook" && s.name === "tool.execute.before"
    );

    const launch = steps[launchAt];

    if (launch?.op !== "hook") {
      continue;
    }

    dispatches += 1;

    const reviewAt = steps.findIndex(
      (step) => step.op === "sessionCreate" && step.session === launch.session
    );

    assert.ok(reviewAt !== -1 && reviewAt < launchAt);

    const ship = steps.slice(0, reviewAt);

    const submittedAt = ship.findIndex(
      (step) => step.op === "command" && step.name === "directorate-ship"
    );

    const promotedAt = ship.findIndex(
      (step) => step.op === "inboxSettle" && step.notification !== "repeat"
    );

    const startedAt = ship.findIndex(
      (step) => step.op === "execution" && step.outcome === "started"
    );

    const terminalAt = ship.findIndex(
      (step) => step.op === "execution" && step.outcome !== "started"
    );

    assert.ok(
      submittedAt !== -1 &&
        submittedAt < promotedAt &&
        promotedAt < startedAt &&
        startedAt < terminalAt
    );
    shipSchedules.add(hashScript({ steps: ship }));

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

    assert.ok(
      ordinary.every(
        ({ op }, index) =>
          op !== "reload" || ordinary[index + 1]?.op === "barrier"
      )
    );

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
    dispatchEndings.add(`${first.outcome}:${first.notification}`);

    if (repeat) {
      assert.equal(first.notification, "emit");
      assert.deepEqual(repeat, { ...first, notification: "repeat" });
    }
  }

  assert.ok(dispatches >= 1900);
  assert.equal(dispatchEndings.size, 6);
  assert.ok(shipSchedules.size >= 10);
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
